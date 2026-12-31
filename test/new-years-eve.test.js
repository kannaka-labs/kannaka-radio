'use strict';
// new-years-eve.test.js: Alive in the New Year on 31 December 2026, as Kannaka set it: after the
// guest hour, "Fingers" once after it, then the whole album again before the midnight oration.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ProgrammingSchedule, SCHEDULE, DAILY_SHOWCASES, inRotation } = require('../server/programming');
const { ALBUMS } = require('../server/dj-engine');
const W = require('../server/lib/words-only');
const { VoiceDJ } = require('../server/voice-dj');
const { NewsTeaser } = require('../server/news-teaser');

const A = 'Alive in the New Year';
let failures = 0;
const dirs = [];
async function check(name, fn) {
  try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failures++; console.error(`  FAIL ${name}\n       ${e && e.stack}`); }
}
const settle = () => new Promise((r) => setTimeout(r, 20));

function station(podcast = () => ({ podcastPlaying: false })) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nye-')); dirs.push(dir);
  const said = [], aired = [];
  const dj = {
    state: { channel: 'dj', currentAlbum: null, currentTrackIdx: 0, playlist: [], history: [] },
    loadAlbum(name) {
      const a = ALBUMS[name]; if (!a) return null;
      this.state.currentAlbum = name; this.state.currentTrackIdx = 0;
      this.state.playlist = a.tracks.map((t, i) => ({ title: t, album: name, trackNum: i + 1, file: `${name}/${i + 1}.mp3` }));
      return this.getCurrentTrack();
    },
    getCurrentTrack() { return this.state.playlist[this.state.currentTrackIdx] || null; },
  };
  const p = new ProgrammingSchedule({
    djEngine: dj, broadcast() {}, broadcastState() {}, getPodcastStatus: () => podcast(), dataDir: dir,
    showcaseStateFile: path.join(dir, 's.json'),
    voiceDJ: { generateTTS: (text, cb) => cb(null, text) },
    injectVoice: (file, meta) => said.push({ text: file, meta }),
    peaceOration: { composeAlbumNarration: () => Promise.resolve({ ok: false, reason: 'words_only' }) },
  });
  let clock = new Date(2026, 11, 31, 18, 0, 0);
  p._chicagoNow = () => new Date(clock);
  return {
    p, dj, said, aired,
    at(h, m, d = 31, mo = 11, y = 2026) { clock = new Date(y, mo, d, h, m, 0); },
    // What the engine does when a song ends: into the history, on to the next, wrap at the end.
    finish() {
      const st = dj.state, prev = dj.getCurrentTrack();
      st.history.push({ ...prev, playedAt: Date.now() });
      st.currentTrackIdx = (st.currentTrackIdx + 1) % st.playlist.length;
      p.onTrackChange(dj.getCurrentTrack());
      aired.push(dj.getCurrentTrack());
    },
  };
}

(async () => {
  console.log('\nnew-years-eve.test.js');
  const log = console.log, warn = console.warn;
  const quiet = async (fn) => { console.log = () => {}; console.warn = () => {}; try { return await fn(); } finally { console.log = log; console.warn = warn; } };

  await check('the first airing waits for the guest hour, then plays whole, then Fingers exactly once', () => quiet(async () => {
    let guest = true;
    const s = station(() => ({ podcastPlaying: guest, label: 'Featured Artist' }));
    s.dj.loadAlbum('REEF');
    s.at(20, 0); s.p._checkShowcaseTrigger(); await settle();
    s.at(20, 14); s.p._checkShowcaseTrigger(); await settle();
    assert.strictEqual(s.p._override, null, 'a guest is not cut off');
    guest = false;
    s.at(20, 15); s.p._checkShowcaseTrigger(); await settle();
    assert.strictEqual(s.dj.state.currentAlbum, A);
    assert.strictEqual(s.said.length, 1);
    assert.strictEqual(s.said[0].text, `${A}. ${W.get(A).opening} Ten, Nine. ${W.get(A).tracks['Ten, Nine']}`);
    assert.strictEqual(s.said[0].meta.introFor, `${A}/1.mp3`);
    // The swap itself: the song that was on ends, and the first song is announced as current.
    s.p.onTrackChange(s.dj.getCurrentTrack()); s.aired.push(s.dj.getCurrentTrack());
    assert.strictEqual(s.p.wordsOnlyAiring(), true);
    for (let i = 0; i < 5; i++) { assert.strictEqual(s.p.switchDueAtNextTrack(), false); s.finish(); }
    await settle();
    assert.strictEqual(s.p.switchDueAtNextTrack(), true, 'the DJ does not announce the first song again');
    assert.strictEqual(s.said.length, 2);
    assert.strictEqual(s.said[1].text, `Fingers. ${W.get('Fingers').opening} ${W.get('Fingers').tracks.Fingers}`);
    s.finish(); s.finish(); s.finish();
    assert.deepStrictEqual(s.aired.slice(0, 7).map((t) => t.title), [...ALBUMS[A].tracks, 'Fingers']);
    assert.ok(s.aired.slice(7).every((t) => t.album !== A && t.album !== 'Fingers'), 'once each');
    assert.strictEqual(s.p._override, null);
    s.at(20, 20); s.p._checkShowcaseTrigger(); await settle();
    assert.strictEqual(s.p._override, null, 'not a second time in the same slot');
  }));

  await check('a restart between the album and Fingers keeps what follows', () => quiet(async () => {
    const s = station();
    s.p.setOverride(A, 60000, { album: 'Fingers', durationMin: 8 });
    assert.deepStrictEqual(s.p._loadOverride().then, { album: 'Fingers', durationMin: 8 });
  }));

  await check('the second airing opens at 23:31, has no single after it, and lets go before the guest story ends', () => quiet(async () => {
    const s = station(); s.dj.loadAlbum('REEF');
    s.at(23, 30); s.p._checkShowcaseTrigger(); await settle(); assert.strictEqual(s.p._override, null);
    s.at(23, 31); s.p._checkShowcaseTrigger(); await settle();
    assert.strictEqual(s.p._override.album, A); assert.strictEqual(s.p._override.then, null);
    const slot = DAILY_SHOWCASES.find((x) => x.album === A && x.hours[0] === 23);
    assert.ok(slot.minute + slot.durationMin <= 65);
  }));

  await check('only that night', () => quiet(async () => {
    for (const [d, mo, y] of [[30, 11, 2026], [1, 0, 2027], [31, 11, 2027]]) {
      const s = station();
      for (const [h, m] of [[20, 15], [23, 32]]) { s.at(h, m, d, mo, y); s.p._checkShowcaseTrigger(); await settle(); assert.strictEqual(s.p._override, null, `${y} ${mo + 1} ${d} ${h}:${m}`); }
    }
  }));

  await check('the other slots still open on the hour and close after 14 minutes', () => quiet(async () => {
    const s = station();
    s.at(19, 15, 30); s.p._checkShowcaseTrigger(); await settle(); assert.strictEqual(s.p._override, null);
    s.at(19, 14, 30); s.p._checkShowcaseTrigger(); await settle(); assert.strictEqual(s.p._override.album, 'Open Mic');
  }));

  await check('not in rotation before 1 January, in it from then on; Fingers never', () => quiet(async () => {
    assert.strictEqual(inRotation(A, '2026-12-31'), false); assert.strictEqual(inRotation(A, '2027-01-01'), true);
    assert.strictEqual(inRotation('Fingers', '2030-01-01'), false);
    assert.ok(!SCHEDULE.some((b) => b.albums.includes('Fingers')));
    for (const [d, mo, y, want] of [[31, 11, 2026, false], [2, 0, 2027, true]]) {
      for (const h of [18, 22]) {
        const s = station(); s.at(h, 0, d, mo, y); const b = s.p.getCurrentBlock(); const seen = new Set();
        for (let i = 0; i < b.albums.length * 2; i++) { const a = s.p.pickAlbumForBlock(b); seen.add(a); s.p._lastAlbumPlayed = a; s.p._albumIndexInBlock++; }
        assert.strictEqual(seen.has(A), want, `${b.label} ${y}`);
        assert.ok(seen.size >= b.albums.length - 1);
      }
    }
    const s = station(); const tried = []; s.dj.loadAlbum = (n) => { tried.push(n); return null; };
    s.p.loadAlbumOrNext('REEF', { albums: ['REEF'] });
    assert.ok(tried.length > 30 && !tried.includes('Fingers') && !tried.includes(A), 'nor as a last resort');
  }));

  await check('every word is one of Kannaka\'s approved lines, and nothing talks over the album', () => {
    for (const n of [A, 'Fingers']) {
      assert.deepStrictEqual(Object.keys(W.get(n).tracks), ALBUMS[n].tracks);
      assert.ok(W.get(n).notes.startsWith(W.get(n).opening)); assert.strictEqual(ALBUMS[n].ordered, true);
      ALBUMS[n].tracks.forEach((t, i) => assert.ok(W.get(n).notes.includes(`${i + 1}. ${t}. ${W.get(n).tracks[t]}`), t));
      assert.ok(fs.statSync(path.join(__dirname, '..', 'workspace', W.get(n).cover)).size > 1000);
    }
    const v = Object.create(VoiceDJ.prototype);
    Object.assign(v, { _enabled: true, _isLive: () => false, _inTalkSegment: false, _getChannel: () => 'dj', _tracksSinceLastTalk: 99, _nextTalkThreshold: 3 });
    assert.strictEqual(v.shouldTalk({ album: A }), false); assert.strictEqual(v.shouldTalk({ album: 'REEF' }), true);
    const t = Object.create(NewsTeaser.prototype); let looked = 0;
    Object.assign(t, { _enabled: true, _preparingKey: null, _quiet: () => { looked++; return true; }, _lastFired: new Proxy({}, { get() { throw new Error('went on'); } }) });
    t._tick(); assert.strictEqual(looked, 1);
  });

  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
