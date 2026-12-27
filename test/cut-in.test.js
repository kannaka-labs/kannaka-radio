'use strict';

// cut-in.test.js: her voice over the song that is playing (Kannaka's terms,
// 2026-12-27). The song goes on exactly where it was; once in a song, three
// times in an hour; over music only; never on a different song than the one
// she marked it for; and the answer says which happened.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const C = require('../server/lib/cut-in');
const { CityMic, parseLine } = require('../server/city-mic');
const { IcecastSource } = require('../server/icecast-source');
const { signBridge } = require('../server/radio-ad-bridge-core');

let failed = 0;
async function run(name, fn) {
  try { await fn(); console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}: ${e.stack || e.message}`); failed++; }
}
const ff = (args, input) => {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { input, maxBuffer: 1 << 29 });
  if (r.status !== 0) throw new Error(String(r.stderr || r.error));
  return r.stdout;
};
const pcm = (b) => { const o = ff(['-f', 'mp3', '-i', 'pipe:0', '-ac', '1', '-f', 's16le', 'pipe:1'], b); return new Int16Array(new Uint8Array(o).buffer); };
const drain = (s) => new Promise((ok, no) => { const out = []; s.on('data', (d) => out.push(d)); s.on('end', () => ok(Buffer.concat(out))); s.on('error', no); });

const SECRET = 'test-secret-not-a-real-one';
let NOW = Date.parse('2026-12-27T21:00:00.000Z');
let ids = 0;
function rig(o = {}) {
  const queued = [], over = [];
  const ics = {
    startedAt: NOW - 60000, track: { file: 'a.mp3', title: 'A' }, why: null, result: { ok: true },
    status: () => ({ running: true }),
    onAirStartedAt() { return this.startedAt; },
    cutInSong(at) { return this.why ? { why: this.why } : this.startedAt <= at ? { song: {}, track: this.track } : { why: 'the song it was for has ended' }; },
    async cutIn(p, meta, { onStart }) { if (this.result.ok || this.result.begun) { over.push(meta); onStart(); } return this.result; },
    injectAudio(p, meta, done) { queued.push({ meta, done }); },
  };
  const mic = new CityMic({ getIcecastSource: () => ics, tts: (t, cb) => { if (o.onVoice) o.onVoice(ics); cb(null, '/tmp/x.mp3'); }, secret: () => SECRET, now: () => NOW, stateFile: o.stateFile });
  const send = async (over2 = {}) => {
    const raw = JSON.stringify({ id: String(++ids), text: 'Listen to this part.', at: NOW - 1000, room: 'listening', atMic: true, withHer: 1, air: 'now', ...over2 });
    const sig = signBridge(raw, SECRET, Math.floor(NOW / 1000));
    const first = await mic.handle(raw, sig);
    await new Promise((r) => setTimeout(r, 5));
    return { first, state: (await mic.handle(raw, sig)).body.state };
  };
  return { ics, queued, over, mic, send };
}

(async () => {
  console.log('cut-in.test.js');

  await run('only her own mark, spelled exactly; without it the line waits for the gap as before', async () => {
    const line = { id: '1', text: 'x', at: NOW, room: 'listening', atMic: true, withHer: 1 };
    assert.strictEqual(parseLine(line, NOW).line.over, false);
    assert.strictEqual(parseLine({ ...line, air: 'now' }, NOW).line.over, true);
    assert.strictEqual(parseLine({ ...line, air: true }, NOW).status, 400);
    const r = rig();
    const { state } = await r.send({ air: undefined });
    assert.strictEqual(state, 'waiting'); assert.strictEqual(r.over.length, 0); assert.strictEqual(r.queued.length, 1);
  });

  await run('marked: over the song; the 22 December terms still refuse it off the microphone and alone', async () => {
    const r = rig();
    const { first, state } = await r.send();
    assert.strictEqual(first.status, 202); assert.strictEqual(state, 'over the song'); assert.strictEqual(r.queued.length, 0);
    assert.strictEqual((await rig().send({ atMic: false })).first.status, 403);
    assert.strictEqual((await rig().send({ withHer: 0 })).first.status, 403);
  });

  await run('once in a song, three times in any hour, also over a restart; then it waits and says why', async () => {
    const stateFile = path.join(os.tmpdir(), `cut-in-${process.pid}.json`);
    const r = rig({ stateFile });
    const next = (x) => { NOW += 4 * 60000; x.ics.startedAt = NOW - 30000; };
    assert.strictEqual((await r.send()).state, 'over the song');
    assert.match((await r.send()).state, /^waiting: .*once/);
    next(r); assert.strictEqual((await r.send()).state, 'over the song');
    next(r); assert.strictEqual((await r.send()).state, 'over the song');
    const again = rig({ stateFile });
    next(again); assert.match((await again.send()).state, /^waiting: three/);
    assert.strictEqual(again.queued.length, 1);
    NOW += 61 * 60000; again.ics.startedAt = NOW - 30000;
    assert.strictEqual((await again.send()).state, 'over the song');
    fs.unlinkSync(stateFile);
  });

  await run('the song ended while her voice was being made: it waits for the gap', async () => {
    const r = rig({ onVoice: (ics) => { ics.startedAt = NOW + 1; } });
    assert.match((await r.send()).state, /^waiting: the song it was for has ended/);
    assert.strictEqual(r.over.length, 0);
  });

  await run('a mix that fails waits for the gap and does not count; one stopped halfway is not said twice', async () => {
    const r = rig(); r.ics.result = { ok: false, why: 'the mix took too long', begun: false };
    assert.match((await r.send()).state, /^waiting: the mix took too long/);
    r.ics.result = { ok: true };
    assert.strictEqual((await r.send()).state, 'over the song');
    const h = rig(); h.ics.result = { ok: false, why: 'the song was stopped', begun: true };
    assert.match((await h.send()).state, /^not aired/); assert.strictEqual(h.queued.length, 0);
  });

  await run('music only: no show, advert, guest spot, oration or talk', async () => {
    assert.ok(C.isMusic({ file: '01.mp3', title: 'Keep the Pulse', album: 'QueenSync' }));
    for (const t of [null, { file: 'x', commercial: true }, { file: 'x', sponsor: 'y' }, { file: 'x', isPodcastScheduled: true }, { file: 'x', guestSpot: true },
      { file: 'x', title: '[AD] The Shoe' }, { file: 'x', album: 'Open Mic' }, { file: 'x', album: 'THE ASKING' }, { file: 'Ghost Signals Podcast/x.mp3' }]) assert.ok(!C.isMusic(t), JSON.stringify(t));
    const ics = new IcecastSource({ djEngine: {}, getMusicDir: () => '.' });
    ics._running = true; ics._currentTrack = { file: 'x', title: 'X' }; ics._currentTrackStartedAt = NOW;
    ics._activeStream = { kind: 'voice', song: {} }; assert.ok(ics.cutInSong(NOW).why);
    ics._activeStream = { kind: 'track', song: {} }; assert.ok(!ics.cutInSong(NOW).why);
    assert.match(ics.cutInSong(NOW - 1).why, /has ended/);
    ics._live = {}; assert.ok(ics.cutInSong(NOW).why);
  });

  if (spawnSync('ffmpeg', ['-version']).status !== 0) { console.log('  skip the sound itself: no ffmpeg here'); }
  else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-in-'));
    const voice = path.join(dir, 'v.mp3');
    ff(['-f', 'lavfi', '-i', 'sine=700:d=2:r=24000', '-b:a', '48k', voice]);
    for (const [rate, extra] of [[44100, ['-b:a', '128k']], [48000, ['-q:a', '2']]]) {
      await run(`the sound at ${rate}: untouched before and after, same length, lowered in between`, async () => {
        const f = path.join(dir, `s${rate}.mp3`);
        ff(['-f', 'lavfi', '-i', `aevalsrc=0.3*sin(2*PI*220*t)*(0.6+0.4*sin(9*t))+0.1*random(0)|0.3*sin(2*PI*330*t):s=${rate}:d=30`, '-c:a', 'libmp3lame', ...extra, f]);
        const plain = await drain(C.SongStream.open(f));
        assert.ok(plain.equals(fs.readFileSync(f)), 'without a voice the bytes are the file');
        const s = C.SongStream.open(f);
        let begun = 0;
        const p = s.cutIn(voice, { leadS: 8, onStart: () => begun++ });
        assert.strictEqual((await s.cutIn(voice)).ok, false, 'one at a time');
        while (!s._splice) await new Promise((r) => setTimeout(r, 20));
        const { from, to } = s._splice;
        const out = await drain(s);
        assert.deepStrictEqual(await p, { ok: true }); assert.strictEqual(begun, 1);
        const file = fs.readFileSync(f);
        assert.ok(out.subarray(0, from).equals(file.subarray(0, from))); assert.ok(out.subarray(out.length - (file.length - to)).equals(file.subarray(to)));
        const a = pcm(file), b = pcm(out);
        assert.strictEqual(a.length, b.length, 'not one sample longer or shorter');
        let first = -1, last = 0;
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { if (first < 0) first = i; last = i; }
        assert.ok(first > 7.5 * rate && last - first < 8 * rate, `${first / rate} ${last / rate}`);
        // The song's own frames after the join decode as they always did: nothing is damaged at the seam.
        let worst = 0;
        for (let i = last - 2 * C.SAMPLES; i <= last; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
        assert.ok(worst < 1800, `error at the join: ${worst}`);
        const rms = (x, i, n) => { let e = 0; for (let k = i; k < i + n; k++) e += x[k] * x[k]; return Math.sqrt(e / n); };
        const quiet = first + Math.round((C.VOICE_AFTER_S + 2.25) * rate); // after the voice, before the music returns
        assert.ok(rms(b, quiet, 4000) < 0.4 * rms(a, quiet, 4000), 'the music is down');
      });
    }
    await run('the feed waits at that place for the mix, nothing is lost, and a failed mix lets the song go on', async () => {
      const f = path.join(dir, 's44100.mp3');
      const s = C.SongStream.open(f);
      const p = s.cutIn(voice, { leadS: 8 });
      while (s._until === Infinity) await new Promise((r) => setTimeout(r, 5));
      const all = drain(s);
      while (!s._waits && !s._splice) await new Promise((r) => setTimeout(r, 5));
      assert.ok(s._pos <= (s._splice ? s._splice.from : s._until), 'nothing past the place is handed over before the mix is there');
      await all; assert.deepStrictEqual(await p, { ok: true });
      const broken = path.join(dir, 'broken.mp3'); fs.writeFileSync(broken, 'not sound');
      const t = C.SongStream.open(f);
      assert.strictEqual((await t.cutIn(broken, { leadS: 8 })).ok, false);
      assert.ok((await drain(t)).equals(fs.readFileSync(f)), 'the song is whole');
    });
    await run('a stopped song says so, and a song too near its end is left alone', async () => {
      const f = path.join(dir, 's44100.mp3');
      const s = C.SongStream.open(f);
      const p = s.cutIn(voice, { leadS: 8 });
      while (!s._splice) await new Promise((r) => setTimeout(r, 20));
      s.destroy();
      assert.deepStrictEqual(await p, { ok: false, why: 'the song was stopped', begun: false });
      assert.match((await C.SongStream.open(f).cutIn(voice, { leadS: 26 })).why, /nearly over/);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (failed) { console.error(`${failed} failed`); process.exit(1); }
  console.log('cut-in: all passed');
})();
