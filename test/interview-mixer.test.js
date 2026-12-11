'use strict';

// interview-mixer.test.js — the on-air mix of the live interview (his mic +
// her voice + the bed while she thinks) and the stream's live-feed hand-off.
// The mixer's frame logic is exercised without its clock or an encoder.

const assert = require('assert');
const { InterviewMixer, mixFrame, resampleTo44k, synthRoomTone, FRAME, SR } = require('../server/lib/interview-mixer');
const { IcecastSource } = require('../server/icecast-source');
const { onAirView } = require('../server/lib/on-air-view');

let failed = 0;
function run(name, fn) { try { fn(); console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}: ${e.stack || e.message}`); failed++; } }
const fill = (v, n = FRAME) => new Int16Array(n).fill(v);
const rms = (a) => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length);
function mixer(o = {}) { const m = new InterviewMixer({ log: () => {}, ...o }); m._running = true; return m; }
const pcmBuf = (v, samples) => Buffer.from(fill(v, samples).buffer);

console.log('interview-mixer.test.js');

run('mixFrame sums mic and voice and never wraps around', () => {
  assert.strictEqual(mixFrame(fill(1000), fill(2000), null, { mic: 1, voice: 1 })[0], 3000);
  const hot = mixFrame(fill(30000), fill(30000), null, { mic: 1, voice: 1 });
  assert.ok(hot[0] > 26000 && hot[0] <= 32767, String(hot[0]));
  const cold = mixFrame(fill(-30000), fill(-30000), null, { mic: 1, voice: 1 });
  assert.ok(cold[0] < -26000 && cold[0] >= -32768);
  assert.strictEqual(mixFrame(null, null, null, {})[5], 0);
});

run('the bed ramps inside a frame (no step)', () => {
  const f = mixFrame(null, null, fill(10000), { bedFrom: 0, bedTo: 0.1 });
  assert.strictEqual(f[0], 0);
  assert.ok(f[FRAME - 1] > 900 && f[FRAME - 1] <= 1000);
});

run('a late microphone is silence, not a stall; a small cushion is built first', () => {
  const m = mixer();
  assert.strictEqual(rms(m.nextFrame()), 0, 'no mic yet: the clock still produces a frame');
  m.pushMic(pcmBuf(5000, FRAME * 3));                         // 60 ms: under the 120 ms cushion
  assert.strictEqual(rms(m.nextFrame()), 0);
  m.pushMic(pcmBuf(5000, FRAME * 5));                         // now 160 ms
  assert.strictEqual(m.nextFrame()[0], 5000);
  for (let i = 0; i < 7; i++) m.nextFrame();
  assert.strictEqual(rms(m.nextFrame()), 0, 'ran dry: silence');
  assert.strictEqual(m.stats.micUnderruns, 1);
});

run('a flood of microphone audio is capped (latency does not grow)', () => {
  const m = mixer();
  for (let i = 0; i < 200; i++) m.pushMic(pcmBuf(1, FRAME));  // 4 s arrive at once
  assert.ok(m._micSamples <= SR * 1.2 + FRAME, String(m._micSamples));
  assert.ok(m.stats.micDropped > 0);
});

run('mic at another rate is resampled; a muted mic is silent', () => {
  assert.strictEqual(resampleTo44k(fill(7, 48000), 48000).length, 44100);
  assert.strictEqual(resampleTo44k(fill(7, 16000), 16000)[100], 7);
  const m = mixer();
  m.pushMic(pcmBuf(5000, 48000 / 2), 48000);
  m.setMicMuted(true);
  assert.strictEqual(rms(m.nextFrame()), 0);
});

run('her sentences play in the order queued, with start/end callbacks; cut ends them at once', () => {
  const m = mixer();
  const seen = [];
  m.queueVoice(fill(1000, FRAME * 2), { id: 1, onStart: () => seen.push('s1'), onEnd: (e) => seen.push(e ? 'x1' : 'e1') });
  m.queueVoice(fill(2000, FRAME * 2), { id: 2, onStart: () => seen.push('s2'), onEnd: (e) => seen.push(e ? 'x2' : 'e2') });
  assert.strictEqual(m.nextFrame()[0], 1000);
  assert.strictEqual(m.nextFrame()[0], 1000);
  assert.deepStrictEqual(seen, ['s1', 'e1']);
  let gap = 0;
  while (m.nextFrame()[0] === 0) gap++;                        // the breath between sentences
  assert.ok(gap >= 5 && gap <= 12, String(gap));
  assert.deepStrictEqual(seen, ['s1', 'e1', 's2']);
  assert.strictEqual(m.cutVoice('stop'), 1);
  assert.deepStrictEqual(seen, ['s1', 'e1', 's2', 'x2']);
  assert.strictEqual(m.nextFrame()[0], 0);
  assert.strictEqual(m.voiceBusy(), false);
});

run('while she thinks listeners hear the bed within a second; it leaves when her voice starts', () => {
  const m = mixer({ bedPcm: fill(10000, SR), bedGainDb: -20 });
  assert.strictEqual(rms(m.nextFrame()), 0, 'no bed unless asked');
  m.setBed(true);
  let frames = 0, level = 0;
  while (frames < 100 && level < 990) { level = rms(m.nextFrame()); frames++; }
  assert.ok(frames * 20 <= 1000, `bed at full level after ${frames * 20} ms`);
  assert.ok(Math.abs(level - 1000) < 15, String(level));       // 10000 at −20 dB
  m.queueVoice(fill(0, FRAME * 60), {});                       // her (silent, for the test) voice
  let out = 0;
  for (let i = 0; i < 30; i++) out = rms(m.nextFrame());
  assert.strictEqual(out, 0, 'the bed is gone under her voice within 600 ms');
});

run('the bed goes out at its set level whatever the level of the loop (audible, well under a voice)', () => {
  for (const loop of [fill(20000, SR), fill(300, SR), synthRoomTone(4)]) {
    const m = mixer({ bedPcm: loop, bedLevelDb: -40 });
    m.setBed(true);
    let acc = [];
    for (let i = 0; i < 150; i++) { const f = m.nextFrame(); if (i >= 50) acc = acc.concat(Array.from(f)); }
    const level = 20 * Math.log10(rms(acc) / 32768);
    assert.ok(Math.abs(level + 40) < 2.5, `${level.toFixed(1)} dBFS`);
  }
});

run('the fallback bed is quiet, loopable room tone (no words, no voice)', () => {
  const tone = synthRoomTone(4);
  assert.strictEqual(tone.length, SR * 4);
  const level = 20 * Math.log10(rms(tone) / 32768);
  assert.ok(level < -20 && level > -45, `${level.toFixed(1)} dBFS before the bed gain`);
});

run('stream hand-off: the live feed owns now-playing, parks the queue, and gives the mount back', () => {
  const src = new IcecastSource({ djEngine: { getCurrentTrack: () => null }, getMusicDir: () => '.' });
  const written = [];
  src._running = true;
  src._ffmpeg = { stdin: { write: (c) => written.push(c), destroyed: false }, killed: false };
  let cut = 0;
  src._activeStream = { kind: 'track', file: 'song.mp3', cut: () => { cut++; return true; } };
  assert.strictEqual(src.writeLive(Buffer.from('x')), false, 'no live feed: nothing is written');
  const _warn = console.warn, _log = console.log; console.warn = () => {}; console.log = () => {};
  assert.strictEqual(src.beginLive({ label: 'LIVE: Kannaka interviews Nick', album: 'Kannaka Radio — live interview', kind: 'live' }), true);
  assert.strictEqual(cut, 1, 'the song on air was cut');
  assert.strictEqual(src.beginLive({}), false, 'one feed at a time');
  const v = src.onAirVoice();
  assert.strictEqual(v.label, 'LIVE: Kannaka interviews Nick');
  const view = onAirView({ title: 'Some Song', file: 'song.mp3' }, null, v);
  assert.strictEqual(view.current.title, 'LIVE: Kannaka interviews Nick');
  assert.strictEqual(view.current.kind, 'live');
  assert.strictEqual(view.upNext.title, 'Some Song');
  assert.strictEqual(src.writeLive(Buffer.from('abc')), true);
  assert.strictEqual(written.length, 1);
  src._ffmpeg = null;
  assert.strictEqual(src.writeLive(Buffer.from('abc')), false, 'ffmpeg restarting: dropped, no throw');
  assert.strictEqual(src.endLive(), true);
  console.warn = _warn; console.log = _log;
  assert.strictEqual(src.isLive(), false);
  assert.strictEqual(src.onAirVoice(), null);
  assert.strictEqual(src.endLive(), false);
});

run('while a live feed holds the title, track changes behind it do not retitle the stream', () => {
  const md = require('../server/icecast-metadata');
  const http = require('http');
  const real = http.request;
  const pushed = [];
  http.request = (opts) => { pushed.push(decodeURIComponent(String(opts.path).split('song=')[1] || '')); return { on() {}, end() {} }; };
  const had = process.env.ICECAST_HOST;
  try {
    md.release();
    md.hold({ title: 'LIVE: Kannaka interviews a guest', album: 'Kannaka Radio' });
    md.updateMetadata({ title: 'Next Song', album: 'Album' });
    md.release();
    md.updateMetadata({ title: 'Next Song', album: 'Album' });
  } finally { http.request = real; if (had === undefined) delete process.env.ICECAST_HOST; }
  // On a host where metadata is off (no ICECAST_HOST, not Linux) nothing is pushed at all.
  if (pushed.length) assert.deepStrictEqual(pushed, ['LIVE: Kannaka interviews a guest - Kannaka Radio', 'Next Song - Album']);
});

if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
