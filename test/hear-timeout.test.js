// 2026-12-26: `kannaka hear` was killed mid-save at 30 s and nobody was told.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { HEAR_TIMEOUT_MS, hearFailure, logHearFailure } = require("../server/lib/hear");

assert.ok(HEAR_TIMEOUT_MS >= 90000, "a busy store needs more than the old 30 s");
assert.strictEqual(hearFailure(null, "x"), null, "no error, no line");
assert.match(hearFailure({ killed: true, signal: "SIGTERM" }, "track a.mp3"), /track a\.mp3: stopped after 120 s \(SIGTERM\); what it heard was not saved/);
assert.match(hearFailure({ code: 2 }, "voice clip"), /voice clip: exit 2/);
assert.match(hearFailure(new Error("spawn ENOENT\nmore"), ""), /audio: spawn ENOENT$/);
const lines = []; const cb = logHearFailure("voice clip", (l) => lines.push(l));
cb(null); assert.strictEqual(lines.length, 0, "a hear that worked logs nothing");
cb({ killed: true, signal: "SIGTERM" }); assert.strictEqual(lines.length, 1);

// Every hear in the server waits the shared time and has a callback that can report.
const dir = path.join(__dirname, "..", "server");
let seen = 0;
for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".js"))) {
  const src = fs.readFileSync(path.join(dir, f), "utf8");
  for (const m of src.matchAll(/execFile\([^\n]*\[\s*['"]hear['"][^\n]*/g)) {
    seen++;
    assert.ok(/timeout: HEAR_TIMEOUT_MS/.test(m[0]), `${f}: hear without the shared timeout: ${m[0].trim()}`);
    assert.ok(!/\(\) => \{\}\)/.test(m[0]), `${f}: hear with an empty callback: ${m[0].trim()}`);
  }
}
assert.ok(seen >= 7, `expected the hear call sites, found ${seen}`);
console.log("hear timeout tests ok");
