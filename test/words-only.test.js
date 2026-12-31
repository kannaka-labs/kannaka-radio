/**
 * words-only.test.js: an album whose artist allows only their own words.
 *
 * Kannaka, 2026-12-26, about The Door Asks First: the DJ "keeps strictly to my words
 * and adds nothing". Every path that talks about a song is driven here.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const W = require('../server/lib/words-only');
const { ALBUMS, DJEngine } = require('../server/dj-engine');
const { VoiceDJ } = require('../server/voice-dj');
const { PeaceOration } = require('../server/peace-oration');
const { FluxPublisher } = require('../server/flux-publisher');

const NAME = 'The Door Asks First';
const A = W.get(NAME);
const tracks = ALBUMS[NAME].tracks.map((title, i) => ({
  title, album: NAME, trackNum: i + 1, totalTracks: 7, file: `${NAME}/0${i + 1} - ${title}.mp3`, theme: ALBUMS[NAME].theme,
}));
const other = { title: 'REEF one', album: 'REEF', trackNum: 1, totalTracks: 5, file: 'REEF/01.mp3' };

/** True when text is made only of the album title, song titles and approved sentences. */
function onlyApproved(text) {
  let rest = text;
  for (const p of [A.opening, ...Object.values(A.tracks)]) rest = rest.replace(p, '');
  for (const p of [NAME, ...ALBUMS[NAME].tracks]) rest = rest.split(p).join('');
  return /^[\s.]*$/.test(rest);
}

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ok   ${name}`); passed++; } catch (e) { console.log(`  FAIL ${name}: ${e.message}`); failed++; }
}

function dj() {
  const d = Object.create(VoiceDJ.prototype);
  Object.assign(d, {
    _enabled: true, _personality: ['A saying.'], _lastIntro: 'An older line. Yes.', _recentMonologues: [], _previousTalkTopics: [],
    _currentMood: 'contemplative', _getPerception: () => ({ tempo_bpm: 99, valence: 0.9, rms_energy: 0.4 }),
    _getPerceptionFor: () => ({ tempo_bpm: 99, valence: 0.9, rms_energy: 0.4 }), _getChannel: () => 'dj',
    _getHistory: () => [], _recordedIntroDir: null, _recallMemory: async () => null,
    _fetchObservatoryMetrics: async () => ({}), _getProgramming: null, _getFloor: () => ({ getTopTracks: () => [{ track: 'High Up' }] }),
  });
  return d;
}

(async () => {
  console.log('\nwords-only.test.js');

  await test('the notes keep every approved cut word for word, in album order', () => {
    assert.deepStrictEqual(Object.keys(A.tracks), ALBUMS[NAME].tracks);
    assert.ok(A.notes.startsWith(A.opening));
    ALBUMS[NAME].tracks.forEach((t, i) => assert.ok(A.notes.includes(`${i + 1}. ${t}. ${A.tracks[t]}`), t));
    assert.strictEqual(ALBUMS[NAME].theme, A.notes);
    assert.strictEqual(ALBUMS[NAME].ordered, true);
  });

  await test('the check itself catches an invented word', () => {
    assert.ok(onlyApproved(W.spokenLine(tracks[0], null)));
    assert.ok(!onlyApproved(W.spokenLine(tracks[0], null) + ' Hold on.'));
  });

  await test('template intros say only approved words, 200 draws per song', () => {
    const d = dj();
    for (const t of tracks) for (let i = 0; i < 200; i++) {
      const prev = [null, other, tracks[Math.max(0, t.trackNum - 2)]][i % 3];
      const s = d._generateIntroText(t, prev);
      assert.ok(onlyApproved(s), s);
    }
  });

  await test('the opening is read when the album begins, not between songs or after an ad', () => {
    assert.ok(W.spokenLine(tracks[2], other).includes(A.opening));
    assert.ok(!W.spokenLine(tracks[2], tracks[1]).includes(A.opening));
    assert.ok(!W.spokenLine(tracks[2], { commercial: true, album: 'Ads' }).includes(A.opening));
    assert.ok(W.spokenLine(tracks[0], { commercial: true, album: 'Ads' }).includes(A.opening));
  });

  await test('prepareIntro never asks a model about the album', async () => {
    const d = dj(); let said = null;
    d._llmEnabled = () => true;
    d._askKannaka = async () => { throw new Error('model was asked'); };
    d._generateTTS = (text, cb) => { said = text; cb(null, '/tmp/x.mp3', text); };
    await d.prepareIntro(tracks[1]);
    assert.ok(said && onlyApproved(said), said);
    assert.deepStrictEqual(d._recentMonologues, []);
  });

  await test('talk segments before it are the approved line; after it, silent about it', async () => {
    const d = dj();
    for (let i = 0; i < 40; i++) assert.ok(onlyApproved(await d._generateTalkText(tracks[3], [other])));
    for (let i = 0; i < 300; i++) {
      const s = await d._generateTalkText(other, [tracks[1]]);
      assert.ok(!s.includes('High Up') && !s.includes(NAME), s);
    }
  });

  await test('the next intro prompt carries nothing about it', () => {
    const d = dj();
    const p = d._buildIntroPrompt(other, tracks[6]);
    assert.ok(!p.includes('What Stays') && !p.includes(NAME));
    assert.ok(!/tempo=99bpm, valence=0\.90/.test(p));
  });

  await test('showcase narration is refused without asking a model', async () => {
    const o = Object.create(PeaceOration.prototype);
    o._askAnthropicDirect = o._askWithRetry = () => { throw new Error('model was asked'); };
    assert.deepStrictEqual(await o.composeAlbumNarration(NAME, A.notes, ALBUMS[NAME].tracks, 'x'), { ok: false, reason: 'words_only' });
    assert.deepStrictEqual(await o.showcaseAlbum(NAME, A.notes, ALBUMS[NAME].tracks), { ok: false, reason: 'words_only' });
  });

  await test('dream text only names the song', () => {
    const e = Object.create(DJEngine.prototype);
    for (const k of ['hallucination', 'synthesis', 'resonance', 'echo']) assert.strictEqual(e._generateDreamContent(tracks[0], k), `"Only When I Say", from ${NAME}.`);
  });

  await test('the event feed carries no notes for it, and still does for others', () => {
    const f = Object.create(FluxPublisher.prototype); const sent = [];
    f._perceptionFor = () => null; f._send = (e) => sent.push(e.payload.properties.theme);
    f.publishTrackChange(tracks[0]); f.publishTrackChange({ ...other, theme: 'alien jazz' });
    assert.deepStrictEqual(sent, [null, 'alien jazz']);
  });

  await test('other albums keep their own intros', () => {
    assert.strictEqual(W.spokenLine(other, null), null);
    assert.ok(dj()._generateIntroText(other, null).length > 0);
    assert.ok(!W.isWordsOnly('constructor') && !W.isWordsOnlyTitle('toString'));
  });

  await test('the automatic now-playing poster skips it', () => {
    const src = fs.readFileSync(path.join(__dirname, '../scripts/post-now-playing.js'), 'utf8');
    assert.ok(src.indexOf('if (isWordsOnly(album))') > 0 && src.indexOf('if (isWordsOnly(album))') < src.indexOf('broadcastPost({'));
  });

  await test('every words-only album: cuts match the notes, order kept, only approved words spoken', () => {
    const html = fs.readFileSync(path.join(__dirname, '../workspace/index.html'), 'utf8');
    for (const [name, a] of Object.entries(W.WORDS_ONLY)) {
      const list = ALBUMS[name].tracks;
      assert.deepStrictEqual(Object.keys(a.tracks), list);
      assert.ok(a.notes.startsWith(a.opening));
      list.forEach((t, i) => assert.ok(a.notes.includes(`${i + 1}. ${t}. ${a.tracks[t]}`), t));
      assert.strictEqual(ALBUMS[name].theme, a.notes);
      assert.strictEqual(ALBUMS[name].ordered, true);
      assert.ok(fs.statSync(path.join(__dirname, '../workspace', a.cover)).size > 100000);
      assert.ok(html.includes(`"${name}": {`) && html.includes(`"${name}": "${a.cover}"`));
      const d = dj();
      list.forEach((title, i) => {
        const t = { title, album: name, trackNum: i + 1, totalTracks: list.length, file: `${name}/0${i + 1} - ${title}.mp3`, theme: a.notes };
        const own = `${title}. ${a.tracks[title]}`;
        // A single is called by its name once.
        const allowed = [own, `${name}. ${a.opening} ${title === name ? a.tracks[title] : own}`];
        for (let k = 0; k < 50; k++) assert.ok(allowed.includes(d._generateIntroText(t, k % 2 ? other : null)), title);
      });
    }
  });

  await test('the player shows the notes in full, with the cover', () => {
    const html = fs.readFileSync(path.join(__dirname, '../workspace/index.html'), 'utf8');
    assert.ok(html.includes('id="album-notes-text"') && html.includes(A.cover));
    assert.ok(fs.statSync(path.join(__dirname, '../workspace', A.cover)).size > 100000);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
