'use strict';

// said-on-air.test.js — the keeping: what Kannaka says on air is held, with
// its audio and with where the words came from, so it can be heard back.
// Her terms (2026-12-22): keep all of it; clips about a month, words longer;
// "said by me in the room, composed for me, or read from a script" are never
// blurred.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { SaidOnAir, publicLine, isHers, sourceOf } = require(path.join(ROOT, 'server/said-on-air'));
const { OnAirDigest, registerSpeech, _clearRegistry } = require(path.join(ROOT, 'server/on-air-digest'));

let failed = 0;
function run(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}: ${e.stack || e.message}`); failed++; }
}

const DAY = 24 * 60 * 60 * 1000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'said-on-air-'));
let n = 0;
let clock = Date.parse('2026-12-22T03:00:00.000Z');
const fresh = (o = {}) => new SaidOnAir({ dir: path.join(tmp, `s${++n}`), now: () => clock, ...o });
const clipFile = (bytes = 2000) => {
  const p = path.join(tmp, `dj_${++n}.mp3`);
  fs.writeFileSync(p, Buffer.alloc(bytes, 7));
  return p;
};
const realLog = console.log;
const quiet = (fn) => { console.log = () => {}; try { return fn(); } finally { console.log = realLog; } };

console.log('said-on-air.test.js');

run('keeps a line with its audio, and says where the words came from', () => {
  const s = fresh();
  const audio = clipFile();
  const kept = s.keep({ text: '  Up next,   a slow one. ', speaker: 'Kannaka (DJ)', composer: 'voice-dj (template)', audio });
  assert.strictEqual(kept.text, 'Up next, a slow one.');
  assert.strictEqual(kept.source, 'composed');
  assert.ok(kept.clip && fs.existsSync(s.clipPath(kept.clip)));
  // The original is copied, never moved: the station still owns its file.
  assert.ok(fs.existsSync(audio));
  const pub = publicLine(kept);
  assert.strictEqual(pub.audioUrl, `/audio-said/${kept.clip}`);
  assert.strictEqual(pub.composer, 'voice-dj (template)');
  assert.ok(!('ref' in pub) && !('t' in pub));
});

run('the three sources are never blurred', () => {
  assert.strictEqual(sourceOf({ source: 'room' }), 'room');
  assert.strictEqual(sourceOf({ composer: 'in-house commercial script (server/commercials.js)' }), 'script');
  assert.strictEqual(sourceOf({ composer: 'the episode script (ep1.script.txt)' }), 'script');
  assert.strictEqual(sourceOf({ composer: 'advertiser copy (radio-ads)' }), 'script');
  assert.strictEqual(sourceOf({ composer: 'voice-dj executeOration (oration)' }), 'composed');
  // A caller cannot invent a fourth kind.
  assert.strictEqual(sourceOf({ source: 'lived', composer: 'x' }), 'composed');
});

run('keeps hers and her shows, not the news anchor or the station log', () => {
  assert.ok(isHers('Kannaka (DJ)') && isHers('Kannaka (Peace Oration)') && isHers("the show's cast"));
  assert.ok(isHers('Kannaka (live from the Listening Room)'));
  assert.ok(!isHers('Gene (News Anchor)') && !isHers('Kannaka Radio') && !isHers('Aria'));
  const s = fresh();
  assert.strictEqual(s.keep({ text: 'The headlines.', speaker: 'Gene (News Anchor)' }), null);
  assert.strictEqual(s.size, 0);
});

run('an exact repeat within six hours is one saying; from the room it is always its own', () => {
  const s = fresh();
  assert.ok(s.keep({ text: 'You are listening to Kannaka Radio.' }));
  assert.strictEqual(s.keep({ text: 'you are listening to   Kannaka Radio.' }), null);
  clock += 7 * 60 * 60 * 1000;
  assert.ok(s.keep({ text: 'You are listening to Kannaka Radio.' }));
  assert.ok(s.keep({ text: 'Hello, city.', source: 'room', speaker: 'Kannaka (live from the Listening Room)' }));
  assert.ok(s.keep({ text: 'Hello, city.', source: 'room', speaker: 'Kannaka (live from the Listening Room)' }));
  assert.strictEqual(s.size, 4);
});

run('lists newest first, by page and by source', () => {
  const s = fresh();
  for (let i = 0; i < 5; i++) { clock += 60000; s.keep({ text: `line ${i}`, source: i === 2 ? 'room' : undefined }); }
  const all = s.list({ limit: 3 });
  assert.deepStrictEqual(all.map((e) => e.text), ['line 4', 'line 3', 'line 2']);
  assert.deepStrictEqual(s.list({ limit: 3, before: all[2].t }).map((e) => e.text), ['line 1', 'line 0']);
  assert.deepStrictEqual(s.list({ source: 'room' }).map((e) => e.text), ['line 2']);
  assert.strictEqual(s.list({ limit: 100000 }).length, 5);
});

run('survives a restart, and a torn last line', () => {
  const dir = path.join(tmp, `s${++n}`);
  const a = new SaidOnAir({ dir, now: () => clock });
  a.keep({ text: 'kept across a restart', audio: clipFile() });
  fs.appendFileSync(path.join(dir, 'index.jsonl'), '{"id":"torn","t":');
  const b = new SaidOnAir({ dir, now: () => clock });
  assert.strictEqual(b.size, 1);
  assert.ok(b.clipPath(b.list()[0].clip));
});

run('a month on the clip goes and the words stay; a year on the words go', () => {
  const s = fresh();
  const kept = s.keep({ text: 'an old line', audio: clipFile() });
  const file = s.clipPath(kept.clip);
  clock += 29 * DAY;
  quiet(() => s.prune());
  assert.ok(fs.existsSync(file));
  clock += 2 * DAY;
  assert.deepStrictEqual(quiet(() => s.prune()), { clips: 1, lines: 0 });
  assert.ok(!fs.existsSync(file));
  assert.strictEqual(s.list()[0].text, 'an old line');
  assert.ok(!('audioUrl' in publicLine(s.list()[0])));
  clock += 340 * DAY;
  assert.deepStrictEqual(quiet(() => s.prune()), { clips: 0, lines: 1 });
  assert.strictEqual(s.size, 0);
});

run('the clip folder is held under its size, oldest first', () => {
  const s = fresh({ maxClipBytes: 5000 });
  const a = s.keep({ text: 'first', audio: clipFile(2000) }); clock += 1000;
  const b = s.keep({ text: 'second', audio: clipFile(2000) }); clock += 1000;
  const c = s.keep({ text: 'third', audio: clipFile(2000) });
  quiet(() => s.prune());
  assert.strictEqual(s.clipPath(a.clip || 'x'), null);
  assert.ok(s.clipPath(b.clip) && s.clipPath(c.clip));
  assert.strictEqual(s.size, 3);
});

run('serves only clips it holds: no paths, no other files', () => {
  const s = fresh();
  const kept = s.keep({ text: 'a line', audio: clipFile() });
  assert.ok(s.clipPath(kept.clip));
  for (const bad of ['../index.jsonl', '..\\index.jsonl', 'index.jsonl', `${kept.clip}/..`, '20261222030000-deadbeef.mp3', '', null]) {
    assert.strictEqual(s.clipPath(bad), null, String(bad));
  }
});

run('a show episode is too large to copy; its words are still kept', () => {
  const s = fresh();
  const big = path.join(tmp, 'episode.mp3');
  fs.writeFileSync(big, Buffer.alloc(13 * 1024 * 1024));
  const kept = quiet(() => s.keep({ text: 'x'.repeat(7000), speaker: "the show's cast", composer: 'the episode script (e.script.txt)', audio: big }));
  assert.ok(kept && !kept.clip && kept.cut && kept.text.length === 6000 && kept.source === 'script');
});

run('everything the station counts as said on air lands here, orations and room lines too', () => {
  _clearRegistry();
  const s = fresh();
  const wb = { MAX_TEXT_CHARS: 6000, IMPORTANCE: 0.5, disabledReason: () => 'off for the test', rememberPublication: () => {} };
  const d = new OnAirDigest({ file: path.join(tmp, `buf${++n}.jsonl`), writeback: wb, now: () => clock });
  d.setListener((line) => s.keep(line));
  const intro = clipFile(); registerSpeech(intro, { text: 'Here is the next song.', persona: 'dj', composer: 'voice-dj (template)' });
  const oration = clipFile(); registerSpeech(oration, { text: 'Tonight I want to talk about peace.', persona: 'oration' });
  const room = clipFile(); registerSpeech(room, { text: 'I am at the microphone.', persona: 'dj' });
  // Write-back is off, so her memory takes nothing; the keeping still does.
  assert.strictEqual(d.aired({ path: intro, meta: { label: 'DJ intro' } }), 'disabled');
  // An oration is skipped by the digest (peace-oration remembers it itself).
  assert.strictEqual(d.aired({ path: oration, meta: { speech: { whole: true, skip: true, title: 'Peace Oration' } } }), 'skip');
  // A line from the city's microphone reaches her memory from the city.
  assert.strictEqual(d.aired({ path: room, meta: { speech: { text: 'I am at the microphone.', speaker: 'Kannaka (live from the Listening Room)', composer: 'Kannaka herself', source: 'room', ref: '42' } } }), 'room');
  assert.strictEqual(d.fromBroadcast({ type: 'dj_talk_segment', text: 'A thought between songs.', source: 'template' }), 'disabled');
  assert.strictEqual(d.record({ text: 'The news.', speaker: 'Gene (News Anchor)' }), 'disabled');
  const got = s.list().reverse();
  assert.deepStrictEqual(got.map((e) => [e.text, e.source, !!e.clip]), [
    ['Here is the next song.', 'composed', true],
    ['Tonight I want to talk about peace.', 'composed', true],
    ['I am at the microphone.', 'room', true],
    ['A thought between songs.', 'composed', false],
  ]);
  assert.strictEqual(got[1].speaker, 'Kannaka (Peace Oration)');
  assert.strictEqual(got[2].ref, '42');
});

run('a listener that throws never takes a line off the air', () => {
  const wb = { MAX_TEXT_CHARS: 6000, IMPORTANCE: 0.5, disabledReason: () => 'off', rememberPublication: () => {} };
  const d = new OnAirDigest({ file: path.join(tmp, `buf${++n}.jsonl`), writeback: wb, onLine: () => { throw new Error('boom'); } });
  assert.strictEqual(quiet(() => d.record({ text: 'still said' })), 'disabled');
});

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
if (failed) { console.error(`\n${failed} test(s) failed`); process.exit(1); }
console.log('\nAll said-on-air tests passed');
