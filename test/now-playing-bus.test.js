"use strict";
// The radio publishes its own now-playing at the seam, with timing, so the
// KAX Listening Room can hold its marquee like /player (2026-12-11). Before,
// the only writer was kannaka-ui-bridge polling /api/state every 5 s, with no
// timing at all.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { stateView, busNowPlaying, busNowPlayingKey, NOW_PLAYING_SUBJECT } = require("../server/lib/on-air-view");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.log(`  FAIL ${name}: ${e && e.message}`); failed++; }
}

const song = { title: "Song A", album: "Album", file: "a.mp3", trackNum: 2, totalTracks: 7, theme: "t" };
const engine = (current) => ({ getState: () => ({ channel: "dj", current, currentAlbum: "Album" }) });
const stream = (onAir, startedAt, voice = null) => ({ onAirTrack: () => onAir, onAirStartedAt: () => startedAt, onAirVoice: () => voice, status: () => ({ running: true }) });

console.log("\nnow-playing-bus.test.js");

test("the subject is inside the radio seat's RADIO.> ACL, which KAX already subscribes (RADIO.events.>)", () => {
  assert.strictEqual(NOW_PLAYING_SUBJECT, "RADIO.events.now_playing");
});

test("the message carries ui-bridge's fields plus the timing a far reader needs", () => {
  const view = stateView(engine(song), stream(song, 9000), 10000, {});
  const m = busNowPlaying(view, { currentAlbum: "Album" });
  assert.deepStrictEqual(
    { title: m.title, album: m.album, track_num: m.track_num, total_tracks: m.total_tracks, theme: m.theme, file: m.file },
    { title: "Song A", album: "Album", track_num: 2, total_tracks: 7, theme: "t", file: "a.mp3" });
  assert.strictEqual(m.on_air_started_at, 9000);
  assert.strictEqual(m.server_now, 10000);
  assert.strictEqual(m.stream_seam_lag_sec, 3.5);
  assert.strictEqual(m.stream_latency_hint_sec, 4.1);
  assert.strictEqual(m.voice, false);
  assert.strictEqual(m.ts, 10000);
  assert.strictEqual(m.agent_id, "kannaka-radio");
  assert.ok(!("artist" in m) && !("kind" in m), "no new display fields: the room's text stays what ui-bridge gave it");
});

test("a voice item on air is the message, with its own seam", () => {
  const voice = { path: "/v/intro.mp3", label: "DJ intro: B", album: "Kannaka Radio", kind: "dj", startedAt: 9500 };
  const m = busNowPlaying(stateView(engine(song), stream(song, 9000, voice), 10000, {}), {});
  assert.strictEqual(m.title, "DJ intro: B");
  assert.strictEqual(m.voice, true);
  assert.strictEqual(m.on_air_started_at, 9500);
});

test("nothing on air: no message", () => {
  assert.strictEqual(busNowPlaying(stateView(engine(null), stream(null, null), 10000, {}), {}), null);
});

test("the dedup key changes with the item or its seam, not with the clock", () => {
  const a1 = busNowPlaying(stateView(engine(song), stream(song, 9000), 10000, {}), {});
  const a2 = busNowPlaying(stateView(engine(song), stream(song, 9000), 25000, {}), {});
  const a3 = busNowPlaying(stateView(engine(song), stream(song, 9100), 25000, {}), {});
  assert.strictEqual(busNowPlayingKey(a1), busNowPlayingKey(a2));
  assert.notStrictEqual(busNowPlayingKey(a1), busNowPlayingKey(a3));
});

test("broadcastState publishes it, only on a new key, and retries after a failed publish", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "server", "index.js"), "utf8");
  const bs = src.slice(src.indexOf("function broadcastState()"), src.indexOf("function broadcastQueue()"));
  assert.ok(/publishNowPlayingBus\(view, state\)/.test(bs), "broadcastState hands its view to the bus");
  const fn = src.slice(src.indexOf("function publishNowPlayingBus("), src.indexOf("function broadcastQueue()"));
  assert.ok(/key === _lastBusNowPlaying\) return/.test(fn), "same key: nothing sent");
  assert.ok(/if \(nats && typeof nats\.publish === "function" && nats\.publish\(NOW_PLAYING_SUBJECT, JSON\.stringify\(msg\)\)\) \{\s*_lastBusNowPlaying = key;/.test(fn),
    "the key is kept only when the publish went out, so a dropped one is retried");
});

console.log(`\n  now-playing bus: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
