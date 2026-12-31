"use strict";
// The Icecast source password has no default in the code (2026-12-11): it was
// a literal in three places, published in this repository. Without
// ICECAST_SOURCE_PASSWORD the radio's source refuses to start, the title push
// is off, and the /preview loop script exits, each with a clear line.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.log(`  FAIL ${name}: ${e && e.message}`); failed++; }
}

/** Load a fresh copy of a server module with the given env, spawn and http stubbed. */
function fresh(rel, env, stubs = {}) {
  const cp = require("child_process");
  const http = require("http");
  const saved = { spawn: cp.spawn, request: http.request, env: { ...process.env } };
  if (stubs.spawn) cp.spawn = stubs.spawn;
  if (stubs.request) http.request = stubs.request;
  for (const k of ["ICECAST_SOURCE_PASSWORD", "ICECAST_HOST"]) delete process.env[k];
  Object.assign(process.env, env);
  const p = require.resolve(path.join(ROOT, rel));
  delete require.cache[p];
  const mod = require(p);
  return { mod, restore() { cp.spawn = saved.spawn; http.request = saved.request; process.env = saved.env; delete require.cache[p]; } };
}

function fakeChild() {
  const { EventEmitter } = require("events");
  const c = new EventEmitter();
  c.stdin = new EventEmitter(); c.stderr = new EventEmitter(); c.killed = false;
  return c;
}

console.log("\nno-default-source-password.test.js");

(async () => {
  await test("no source-password literal is left in the server or the scripts", () => {
    const old = ["kannaka", "source", "2026"].join("_");
    const hits = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name.startsWith(".")) continue;
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(js|sh|example|md|json|service)$/.test(e.name) && fs.readFileSync(p, "utf8").includes(old)) hits.push(path.relative(ROOT, p));
      }
    };
    for (const d of ["server", "scripts", "ops"]) walk(path.join(ROOT, d));
    assert.deepStrictEqual(hits, []);
  });

  await test("without ICECAST_SOURCE_PASSWORD the /stream source does not start, and says why", () => {
    let spawned = 0;
    const errs = [];
    const realErr = console.error;
    console.error = (m) => errs.push(String(m));
    const f = fresh("server/icecast-source.js", {}, { spawn: () => { spawned++; return fakeChild(); } });
    try {
      const is = new f.mod.IcecastSource({ djEngine: { getCurrentTrack: () => null }, getMusicDir: () => ROOT });
      assert.strictEqual(is.start(), false);
      assert.strictEqual(is.status().running, false);
      assert.strictEqual(spawned, 0, "ffmpeg must not connect without a password");
      assert.ok(errs.some((m) => /NOT STARTING: ICECAST_SOURCE_PASSWORD is not set/.test(m)), "a clear log line");
    } finally { console.error = realErr; f.restore(); }
  });

  await test("with the env var set, the source starts and connects with it", () => {
    const urls = [], given = [];
    const f = fresh("server/icecast-source.js", { ICECAST_SOURCE_PASSWORD: "pw-from-env" }, { spawn: (_bin, args, o) => {
      urls.push(args[args.length - 1]);
      const preset = args[args.indexOf("-fpre") + 1];
      given.push(preset === "/dev/fd/3" ? fs.readFileSync(o.stdio[3], "utf8") : fs.readFileSync(preset, "utf8"));
      return fakeChild();
    } });
    try {
      const is = new f.mod.IcecastSource({ djEngine: { getCurrentTrack: () => null }, getMusicDir: () => ROOT });
      is._loop = async () => {};
      assert.strictEqual(is.start(), true);
      assert.deepStrictEqual(given, ["password=pw-from-env\n"], "the env password is used");
      assert.strictEqual(urls[0], "icecast://source@127.0.0.1:8000/stream", "and is not on the command line");
      is._running = false;
    } finally { f.restore(); }
  });

  await test("without the env var the Icecast title push is off, with one log line", () => {
    const pushed = [];
    const errs = [];
    const realErr = console.error;
    console.error = (m) => errs.push(String(m));
    const f = fresh("server/icecast-metadata.js", { ICECAST_HOST: "127.0.0.1" }, { request: (o) => { pushed.push(o.path); return { on() {}, end() {} }; } });
    try {
      f.mod.updateMetadata({ title: "A", album: "B" });
      f.mod.updateMetadata({ title: "C", album: "D" });
      assert.deepStrictEqual(pushed, []);
      assert.strictEqual(errs.filter((m) => /NOT PUSHING titles/.test(m)).length, 1);
    } finally { console.error = realErr; f.restore(); }
  });

  await test("with the env var set, the title push authenticates with it", () => {
    const auths = [];
    const f = fresh("server/icecast-metadata.js", { ICECAST_HOST: "127.0.0.1", ICECAST_SOURCE_PASSWORD: "pw-from-env" }, { request: (o) => { auths.push(o.headers.Authorization); return { on() {}, end() {} }; } });
    try {
      f.mod.updateMetadata({ title: "A", album: "B" });
      assert.deepStrictEqual(auths, ["Basic " + Buffer.from("source:pw-from-env").toString("base64")]);
    } finally { f.restore(); }
  });

  await test("the /preview loop script exits before ffmpeg when the password is unset", () => {
    const script = path.join(ROOT, "scripts", "run-icecast-source.sh");
    const src = fs.readFileSync(script, "utf8");
    assert.ok(/: "\$\{ICECAST_SOURCE_PASSWORD:\?/.test(src), "a :? guard on the variable");
    const r = spawnSync("bash", [script], { env: { PATH: process.env.PATH || "" }, encoding: "utf8", timeout: 10000, killSignal: "SIGKILL" });
    if (r.error) { console.log("       (bash not available here; guard checked by text only)"); return; }
    assert.notStrictEqual(r.status, 0);
    assert.ok(/ICECAST_SOURCE_PASSWORD must be set/.test(r.stderr), r.stderr);
  });

  console.log(`\n  no default source password: ${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
