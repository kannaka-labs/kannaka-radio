"use strict";
// The Icecast source password reaches ffmpeg, but never on its command line.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

if (process.platform === "win32") { console.log("stream-password-off-argv: skipped (needs /dev/fd)"); process.exit(0); }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spw-"));
const got = path.join(dir, "got.json");
fs.writeFileSync(path.join(dir, "ffmpeg"), `#!${process.execPath}
const fs = require("fs"), a = process.argv.slice(2), i = a.indexOf("-fpre");
fs.writeFileSync(${JSON.stringify(got + ".new")}, JSON.stringify({ argv: a, preset: i < 0 ? null : fs.readFileSync(a[i + 1], "utf8") }));
fs.renameSync(${JSON.stringify(got + ".new")}, ${JSON.stringify(got)});
`, { mode: 0o755 });
process.env.PATH = `${dir}:${process.env.PATH}`;
process.env.TMPDIR = path.join(dir, "tmp");
fs.mkdirSync(process.env.TMPDIR);
const { IcecastSource } = require("../server/icecast-source");

async function run(extra) {
  fs.rmSync(got, { force: true });
  const is = new IcecastSource({ djEngine: {}, getMusicDir: () => dir, config: { icecastPassword: "Made-Up_pw=1" }, ...extra });
  is._cfg.icecastPassword = "Made-Up_pw=1";
  is._spawnFfmpeg();
  for (let i = 0; i < 100 && !fs.existsSync(got); i++) await new Promise((r) => setTimeout(r, 50));
  return JSON.parse(fs.readFileSync(got, "utf8"));
}

(async () => {
  for (let n = 0; n < 2; n++) { // the second time is a restart of the encoder
    const g = await run();
    assert.ok(!g.argv.join(" ").includes("Made-Up"), "the password is on the command line");
    assert.strictEqual(g.preset, "password=Made-Up_pw=1\n");
    assert.ok(g.argv.indexOf("-fpre") < g.argv.indexOf("-f", g.argv.indexOf("-c:a")), "it must stand before the output it belongs to");
    assert.match(g.argv[g.argv.length - 1], /^icecast:\/\/[^:@/]+@/);
    assert.deepStrictEqual(fs.readdirSync(process.env.TMPDIR), [], "nothing is left in the temporary folder");
  }
  assert.strictEqual((await run({ outputUrl: "file:///dev/null" })).preset, null);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log("stream-password-off-argv: ok");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
