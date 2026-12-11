"use strict";
// DJ talk segments are text only while /stream is on air (2026-12-11, option
// A): they were never injected into /stream, yet each one ran TTS and
// `kannaka hear` on O1 for speech nobody heard. The text still reaches the
// player's monologue; on-air audio is unchanged. Off /stream (the web-only
// player) the talk is still spoken.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const VoiceDJ = require("../server/voice-dj").VoiceDJ || require("../server/voice-dj");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.log(`  FAIL ${name}: ${e && e.message}`); failed++; }
}

function makeDJ({ streamRunning }) {
  const dj = Object.create(VoiceDJ.prototype);
  const broadcasts = [];
  const tts = [];
  Object.assign(dj, {
    _enabled: true, _isLive: () => false, _inTalkSegment: false, _speaking: false,
    _tracksSinceLastTalk: 0, _randomTalkThreshold: () => 3, _updateMood: () => {},
    _currentMood: "calm", _getHistory: () => [],
    _broadcast: (m) => broadcasts.push(m),
    _kannakabin: path.join(os.tmpdir(), "no-such-kannaka-binary"),
    _generateTalkText: async () => "one two three four five six seven eight nine words here",
    _generateTTS: (text, cb) => tts.push({ text, cb }),
    _getIcecastSource: () => (streamRunning === undefined ? null : { status: () => ({ running: streamRunning }) }),
  });
  return { dj, broadcasts, tts };
}

console.log("\ntalk-text-only-on-stream.test.js");

(async () => {
  await test("on /stream: no TTS (so no `kannaka hear`), the text goes to the monologue, the lock is released once", async () => {
    const { dj, broadcasts, tts } = makeDJ({ streamRunning: true });
    let done = 0;
    await dj.executeTalkSegment({ title: "Next" }, () => done++);
    assert.strictEqual(tts.length, 0, "no speech is synthesised for /stream");
    const msgs = broadcasts.filter((m) => m.type === "dj_talk_segment");
    assert.strictEqual(msgs.length, 1);
    assert.strictEqual(msgs[0].textOnly, true);
    assert.strictEqual(msgs[0].audioUrl, undefined, "no audio to play");
    assert.ok(/nine words/.test(msgs[0].text));
    assert.ok(msgs[0].duration >= 10000, "the voice bar shows it for a readable time");
    assert.strictEqual(done, 1);
    assert.strictEqual(dj._inTalkSegment, false);
    assert.strictEqual(dj._speaking, false);
  });

  await test("off /stream (no icecast source, or one not running) the talk is still spoken", async () => {
    for (const streamRunning of [undefined, false]) {
      const { dj, tts } = makeDJ({ streamRunning });
      await dj.executeTalkSegment({ title: "Next" }, () => {});
      assert.strictEqual(tts.length, 1, `TTS expected with streamRunning=${streamRunning}`);
    }
  });

  await test("the page treats a text-only talk as text: no pause and no frozen now-playing, in any mode", () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "workspace", "index.html"), "utf8");
    const start = html.indexOf("function handleDJTalkSegment(");
    let depth = 0, end = -1;
    for (let j = html.indexOf("{", start); j < html.length; j++) {
      if (html[j] === "{") depth++;
      else if (html[j] === "}" && --depth === 0) { end = j + 1; break; }
    }
    const src = html.slice(start, end);
    const run = new Function("document", "currentMode", "djVoiceEnabled", "addMonologueEntry", "fetchState",
      `var _inTalkSegment = false, _preTalkVolume = 1; ${src}; handleDJTalkSegment(arguments[5]); return _inTalkSegment;`);
    let paused = 0;
    const audio = { paused: false, volume: 1, pause() { paused++; } };
    const doc = { getElementById: (id) => (id === "audio" ? audio : null) };
    const said = [];
    const realSet = global.setTimeout;
    global.setTimeout = () => {};
    try {
      const frozen = run(doc, "music", true, (t) => said.push(t), () => {}, { type: "dj_talk_segment", text: "hello", duration: 10000, textOnly: true });
      assert.strictEqual(paused, 0, "a music-mode listener is not paused for a talk that has no audio");
      assert.strictEqual(frozen, false);
      assert.deepStrictEqual(said, ["hello"], "the text reaches the monologue");
    } finally { global.setTimeout = realSet; }
  });

  console.log(`\n  talk text only on /stream: ${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
