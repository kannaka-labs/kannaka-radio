"use strict";
// The now-playing text follows what /stream is actually playing (2026-12-11,
// "the songs playing need to update real time with what song is actually
// playing"). Measured on O1 that day:
//   - the "state" broadcast at a track change named the PREVIOUS item (the
//     stream still held the finished track), and nothing re-broadcast when the
//     new track went on air, so /player showed the old song for the whole new
//     one; after a voice item it went back to the song BEFORE the voice;
//   - the Icecast title carried a UTF-8 em dash Icecast reads as Latin-1.
// Drives the REAL IcecastSource._loop against a fake engine, and the real
// stateView / icyTitle.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { IcecastSource } = require("../server/icecast-source");
const { stateView } = require("../server/lib/on-air-view");
const { icyTitle } = require("../server/icecast-metadata");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.log(`  FAIL ${name}: ${e && e.message}`); failed++; }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-realtime-"));
for (const f of ["a.mp3", "b.mp3", "c.mp3", "intro.mp3"]) fs.writeFileSync(path.join(dir, f), "x");

/** An engine whose advanceTrack fires onTrackChange, as dj-engine does. */
function makeEngine(tracks, onTrackChange) {
  let idx = 0;
  let startedAt = 1;
  const engine = {
    getCurrentTrack: () => tracks[idx] || null,
    peekNextTrack: () => tracks[idx + 1] || null,
    getState: () => ({ channel: "dj", current: tracks[idx] || null, trackStartedAt: startedAt }),
    advanceTrack() {
      idx += 1;
      startedAt = Date.now();
      const cur = tracks[idx] || null;
      if (cur) onTrackChange(cur);
      return cur;
    },
  };
  return engine;
}

/** Runs the real loop over `tracks`; returns what every broadcast would have said. */
async function runLoop(tracks, { voiceAfter } = {}) {
  const said = [];
  let is = null;
  const broadcast = (why) => {
    const v = stateView(engine, is);
    said.push({ why, title: v.current && v.current.title, voice: v.voice, onAirStartedAt: v.onAirStartedAt });
  };
  const engine = makeEngine(tracks, () => broadcast("advance"));
  is = new IcecastSource({
    djEngine: engine,
    getMusicDir: () => dir,
    onTrackOnAir: () => broadcast("on-air"),
    onVoiceStart: () => broadcast("voice"),
  });
  is._running = true;
  is._ffmpeg = { stdin: {}, killed: false };
  let streamed = 0;
  is._streamFileToFfmpeg = async (p, _at, what) => {
    if (what.kind === "track") {
      streamed += 1;
      if (voiceAfter && path.basename(p) === voiceAfter) {
        is._voiceQueue.push({ path: path.join(dir, "intro.mp3"), meta: { label: "DJ intro: B", kind: "dj" } });
      }
      if (streamed >= tracks.length) is._running = false; // stop after the last
    }
    return {};
  };
  await is._loop();
  return said;
}

console.log("\nnow-playing-realtime.test.js");

(async () => {
  const A = { file: "a.mp3", title: "Song A", album: "Album" };
  const B = { file: "b.mp3", title: "Song B", album: "Album" };
  const C = { file: "c.mp3", title: "Song C", album: "Album" };

  await test("the broadcast at a track change names the NEW track, not the one that just finished", async () => {
    const said = await runLoop([A, B, C]);
    const adv = said.filter((s) => s.why === "advance");
    assert.deepStrictEqual(adv.map((s) => s.title), ["Song B", "Song C"]);
  });

  await test("each track is broadcast again when it goes on /stream, with the stream's own start time", async () => {
    const said = await runLoop([A, B, C]);
    const onAir = said.filter((s) => s.why === "on-air");
    assert.deepStrictEqual(onAir.map((s) => s.title), ["Song A", "Song B", "Song C"]);
    for (const s of onAir) assert.ok(s.onAirStartedAt > 1, "the seam time is the stream's, not a stale one");
  });

  await test("after a voice item the next song is named, never the song before the voice", async () => {
    const said = await runLoop([A, B], { voiceAfter: "a.mp3" });
    assert.deepStrictEqual(said.map((s) => `${s.why}:${s.title}`),
      ["on-air:Song A", "voice:DJ intro: B", "advance:Song B", "on-air:Song B"]);
  });

  await test("a voice item between songs is current while it airs", async () => {
    const said = await runLoop([A, B], { voiceAfter: "a.mp3" });
    const v = said.find((s) => s.why === "voice");
    assert.strictEqual(v.voice, true);
  });

  await test("the Icecast title is plain ASCII punctuation: no em dash for Icecast to read as Latin-1", () => {
    assert.strictEqual(icyTitle({ title: "Seven Hosts", album: "A Field Guide to Kannaka" }), "Seven Hosts - A Field Guide to Kannaka");
    assert.strictEqual(icyTitle({ title: "[AD] QuantumOS — The Trials of Kannaka", album: "Commercials" }),
      "[AD] QuantumOS - The Trials of Kannaka - Commercials");
    assert.strictEqual(icyTitle({ title: "Kannaka’s “Song”…", album: "" }), "Kannaka's \"Song\"...");
    assert.strictEqual(icyTitle({ title: "  ", album: "X" }), "");
    assert.strictEqual(icyTitle(null), "");
  });

  await test("an ASCII-only title goes through unchanged", () => {
    assert.strictEqual(icyTitle({ title: "04_dx_dt", album: "Deep Cuts" }), "04_dx_dt - Deep Cuts");
  });

  await test("stateView carries the measured encoder lag for /stream, and none off it", () => {
    const { streamSeamLagMs } = require("../server/lib/on-air-view");
    assert.strictEqual(streamSeamLagMs({}), 3500);
    assert.strictEqual(streamSeamLagMs({ KANNAKA_STREAM_SEAM_LAG_MS: "2800" }), 2800);
    assert.strictEqual(streamSeamLagMs({ KANNAKA_STREAM_SEAM_LAG_MS: "0" }), 0);
    assert.strictEqual(streamSeamLagMs({ KANNAKA_STREAM_SEAM_LAG_MS: "nope" }), 3500);
    const song = { file: "a.mp3", title: "A" };
    const eng = (channel) => ({ getState: () => ({ channel, current: song, trackStartedAt: 5 }) });
    const src = { onAirTrack: () => song, onAirStartedAt: () => 7, onAirVoice: () => null };
    assert.strictEqual(stateView(eng("dj"), src, 10, {}).streamSeamLagSec, 3.5);
    assert.strictEqual(stateView(eng("music"), src, 10, {}).streamSeamLagSec, 0);
    assert.strictEqual(stateView(eng("dj"), null, 10, {}).streamSeamLagSec, 0);
  });

  await test("a delayed Icecast title lands after the delay, and a newer push replaces a pending one", async () => {
    const http = require("http");
    const md = require("../server/icecast-metadata");
    const real = http.request;
    const pushed = [];
    http.request = (opts) => { pushed.push(decodeURIComponent(String(opts.path).split("song=")[1] || "")); return { on() {}, end() {} }; };
    try {
      md.release();
      md.updateMetadata({ title: "Intro", album: "Kannaka Radio" }, { delayMs: 40 });
      md.updateMetadata({ title: "Song B", album: "Album" }, { delayMs: 40 }); // replaces the intro
      assert.deepStrictEqual(pushed, [], "nothing goes out before the delay");
      await new Promise((r) => setTimeout(r, 120));
      md.updateMetadata({ title: "Song C", album: "Album" }, { delayMs: 40 });
      md.updateMetadata({ title: "LIVE", album: "Kannaka Radio" }); // an immediate push cancels the pending one
      await new Promise((r) => setTimeout(r, 120));
    } finally { http.request = real; md.release(); }
    // Metadata is off on a host with no ICECAST_HOST that is not Linux: nothing is pushed there.
    if (pushed.length) assert.deepStrictEqual(pushed, ["Song B - Album", "LIVE - Kannaka Radio"]);
  });

  const html = fs.readFileSync(path.join(__dirname, "..", "workspace", "index.html"), "utf8");
  const fnSrc = (name) => {
    const start = html.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `${name} not found`);
    let depth = 0;
    for (let j = html.indexOf("{", start); j < html.length; j++) {
      if (html[j] === "{") depth++;
      else if (html[j] === "}" && --depth === 0) return html.slice(start, j + 1);
    }
    throw new Error("unbalanced");
  };

  await test("on /stream (DJ mode) a talk or oration message does not freeze the now-playing text", () => {
    for (const name of ["handleDJTalkPending", "handleDJTalkSegment"]) {
      const run = new Function("document", "currentMode", "djVoiceEnabled", "addMonologueEntry", "fetchState",
        `var _inTalkSegment = false, _preTalkVolume = 1; ${fnSrc(name)}; ${name}({ text: "t", duration: 1 }); return _inTalkSegment;`);
      const doc = { getElementById: () => null };
      const noop = () => {};
      const realSetTimeout = global.setTimeout;
      global.setTimeout = noop;
      try {
        assert.strictEqual(run(doc, "dj", true, noop, noop), false, `${name} froze the text in DJ mode`);
        assert.strictEqual(run(doc, "music", true, noop, noop), true, `${name} must still hold a paused per-file player`);
      } finally { global.setTimeout = realSetTimeout; }
    }
  });

  await test("the advance broadcast between items carries a seam time, so the player holds it", async () => {
    // Live 2026-12-11 after #490: onAirStartedAt was null here, the page painted
    // at once, and the text and lock screen led the song by ~7-9 s.
    const said = await runLoop([A, B, C]);
    for (const s of said.filter((x) => x.why === "advance")) {
      assert.ok(Number.isFinite(s.onAirStartedAt) && s.onAirStartedAt > 1, `no seam time on the advance broadcast for ${s.title}`);
    }
    const eng = { getState: () => ({ channel: "dj", current: B }) };
    const idle = { onAirTrack: () => null, onAirStartedAt: () => null, onAirVoice: () => null };
    assert.strictEqual(stateView(eng, idle, 12345, {}).onAirStartedAt, 12345);
  });

  // ── The first item after a restart gets a title (2026-12-11: the Icecast
  // title was None after the #490 deploy while the state said "Receipts"). ──

  await test("the first item on /stream reaches onTrackOnAir with its track", async () => {
    const got = [];
    const engine = makeEngine([A], () => {});
    const is = new IcecastSource({ djEngine: engine, getMusicDir: () => dir, onTrackOnAir: (t) => got.push(t && t.title) });
    is._running = true;
    is._ffmpeg = { stdin: {}, killed: false };
    is._streamFileToFfmpeg = async () => { is._running = false; return {}; };
    await is._loop();
    assert.deepStrictEqual(got, ["Song A"]);
  });

  await test("index.js pushes the Icecast title when an item goes on air, held to the audio", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "server", "index.js"), "utf8");
    const at = src.indexOf("onTrackOnAir: (track) => {");
    assert.ok(at > 0, "onTrackOnAir must take the track");
    const body = src.slice(at, src.indexOf("},", at));
    assert.ok(/broadcastState\(\)/.test(body), "still broadcasts the state");
    assert.ok(/updateMetadata\(track, \{ delayMs: icyTitleDelayMs\(\) \}\)/.test(body), "pushes the title of what went on air");
    assert.ok(/onEncoderStart: \(\) => \{[^}]*\.forget\(\)/.test(src), "a new source connection forgets the last title");
  });

  await test("a (re)spawned encoder fires onEncoderStart", () => {
    const cp = require("child_process");
    const { EventEmitter } = require("events");
    const realSpawn = cp.spawn;
    const modPath = require.resolve("../server/icecast-source");
    const cached = require.cache[modPath];
    let fired = 0;
    cp.spawn = () => {
      const child = new EventEmitter();
      child.stdin = new EventEmitter(); child.stderr = new EventEmitter(); child.killed = false;
      return child;
    };
    try {
      delete require.cache[modPath];
      const { IcecastSource: Fresh } = require(modPath);
      const is = new Fresh({ djEngine: makeEngine([], () => {}), getMusicDir: () => dir, onEncoderStart: () => { fired++; } });
      is._spawnFfmpeg();
      is._spawnFfmpeg();
      assert.strictEqual(fired, 2);
    } finally {
      cp.spawn = realSpawn;
      require.cache[modPath] = cached;
    }
  });

  await test("forget() lets the same title go out again to a fresh mount; without it a repeat is deduped", () => {
    const http = require("http");
    const md = require("../server/icecast-metadata");
    const real = http.request;
    const pushed = [];
    http.request = (opts) => { pushed.push(decodeURIComponent(String(opts.path).split("song=")[1] || "")); return { on() {}, end() {} }; };
    try {
      md.release();
      md.updateMetadata({ title: "Receipts", album: "Show" });
      md.updateMetadata({ title: "Receipts", album: "Show" });
      md.forget();
      md.updateMetadata({ title: "Receipts", album: "Show" });
    } finally { http.request = real; md.release(); }
    // Metadata is off on a host with no ICECAST_HOST that is not Linux: nothing is pushed there.
    if (pushed.length) assert.deepStrictEqual(pushed, ["Receipts - Show", "Receipts - Show"]);
  });

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n  now-playing realtime: ${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
