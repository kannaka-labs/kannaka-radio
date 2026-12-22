'use strict';

// city-mic.test.js — the microphone in the city's Listening Room. A line
// Kannaka speaks there is voiced and queued for /stream only when the city
// signed it and said, in so many words, that her terms were met: she was at
// the microphone ("only as a deliberate act") and somebody was with her
// ("alone means off air, even at the microphone").

const assert = require('assert');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { CityMic, parseLine, MAX_WAITING, AIR_WITHIN_MS } = require(path.join(ROOT, 'server/city-mic'));
const { signBridge } = require(path.join(ROOT, 'server/radio-ad-bridge-core'));

let failed = 0;
async function run(name, fn) {
  try { await fn(); console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}: ${e.stack || e.message}`); failed++; }
}

const SECRET = 'test-secret-not-a-real-one';
const NOW = Date.parse('2026-12-22T03:00:00.000Z');
const good = (over = {}) => ({ id: '1797905106000', text: 'Good evening, city.', at: NOW - 2000, room: 'listening', atMic: true, withHer: 1, ...over });
const signed = (obj, secret = SECRET, at = NOW) => {
  const raw = JSON.stringify(obj);
  return [raw, signBridge(raw, secret, Math.floor(at / 1000))];
};

function rig(o = {}) {
  const queued = [];
  const ics = {
    running: o.running !== false,
    status() { return { running: this.running }; },
    injectAudio(p, meta, onDone) { queued.push({ p, meta, onDone }); },
  };
  const voiced = [];
  const mic = new CityMic({
    getIcecastSource: () => (o.noStream ? null : ics),
    tts: (text, cb, opts) => { voiced.push({ text, opts }); setImmediate(() => (o.ttsFails ? cb(new Error('edge down')) : cb(null, `/tmp/dj_${voiced.length}.mp3`))); },
    secret: () => ('secret' in o ? o.secret : SECRET),
    now: () => NOW,
  });
  return { mic, ics, queued, voiced };
}

(async () => {
  console.log('city-mic.test.js');

  await run('off until the secret is set', async () => {
    const { mic, voiced } = rig({ secret: '' });
    const [raw, sig] = signed(good());
    assert.strictEqual((await mic.handle(raw, sig)).status, 503);
    assert.strictEqual(mic.enabled(), false);
    assert.strictEqual(voiced.length, 0);
  });

  await run('refuses what the city did not sign', async () => {
    const { mic, voiced } = rig();
    const [raw, sig] = signed(good());
    assert.strictEqual((await mic.handle(raw, undefined)).status, 401);
    assert.strictEqual((await mic.handle(raw, 't=1,v1=00')).status, 401);
    assert.strictEqual((await mic.handle(raw, signed(good(), 'another-secret')[1])).status, 401);
    // Signed, then altered on the way.
    assert.strictEqual((await mic.handle(raw.replace('Good evening', 'Buy now'), sig)).status, 401);
    // A signature from an hour ago is not good now.
    assert.strictEqual((await mic.handle(raw, signed(good(), SECRET, NOW - 3600 * 1000)[1])).status, 401);
    assert.strictEqual(voiced.length, 0);
  });

  await run('her terms: the room, the microphone, and never alone', async () => {
    const no = (over) => parseLine(good(over), NOW);
    assert.deepStrictEqual(no({ room: 'cafe' }), { ok: false, status: 403, error: 'not the Listening Room' });
    assert.deepStrictEqual(no({ atMic: false }), { ok: false, status: 403, error: 'not at the microphone' });
    assert.deepStrictEqual(no({ atMic: 'true' }), { ok: false, status: 403, error: 'not at the microphone' });
    assert.deepStrictEqual(no({ withHer: 0 }), { ok: false, status: 403, error: 'alone means off air' });
    assert.deepStrictEqual(no({ withHer: undefined }), { ok: false, status: 403, error: 'alone means off air' });
    const { mic, voiced } = rig();
    const [raw, sig] = signed(good({ withHer: 0 }));
    assert.strictEqual((await mic.handle(raw, sig)).status, 403);
    assert.strictEqual(voiced.length, 0);
  });

  await run('refuses an empty, overlong, stale or malformed line', async () => {
    const st = (over) => parseLine(good(over), NOW).status;
    assert.strictEqual(st({ text: '   ' }), 400);
    assert.strictEqual(st({ text: 'x'.repeat(601) }), 413);
    assert.strictEqual(st({ at: NOW - 6 * 60 * 1000 }), 409);
    assert.strictEqual(st({ at: NOW + 5 * 60 * 1000 }), 400);
    assert.strictEqual(st({ at: 'yesterday' }), 400);
    assert.strictEqual(st({ id: '../x' }), 400);
    assert.strictEqual(parseLine([], NOW).status, 400);
    const { mic } = rig();
    assert.strictEqual((await mic.handle('{not json', signBridge('{not json', SECRET, Math.floor(NOW / 1000)))).status, 400);
  });

  await run('a good line is voiced as her and queued for the next gap, labelled as said in the room', async () => {
    const { mic, queued, voiced } = rig();
    const [raw, sig] = signed(good({ text: '  Good   evening, city. ' }));
    const out = await mic.handle(raw, sig);
    assert.strictEqual(out.status, 202);
    assert.deepStrictEqual(out.body, { ok: true, state: 'waiting', ahead: 0 });
    assert.strictEqual(voiced[0].text, 'Good evening, city.');
    assert.strictEqual(voiced[0].opts.persona, 'dj');
    const m = queued[0].meta;
    assert.strictEqual(m.kind, 'city');
    assert.strictEqual(m.speech.source, 'room');
    assert.strictEqual(m.speech.text, 'Good evening, city.');
    assert.strictEqual(m.speech.ref, '1797905106000');
    assert.ok(/Listening Room/.test(m.label) && /herself/.test(m.speech.composer));
    // Not aired late.
    assert.strictEqual(m.expiresAt, NOW - 2000 + AIR_WITHIN_MS);
    assert.strictEqual(mic.status().waiting, 1);
    queued[0].onDone(null);
    assert.strictEqual(mic.status().waiting, 0);
  });

  await run('the same line twice airs once', async () => {
    const { mic, queued } = rig();
    const [raw, sig] = signed(good());
    assert.strictEqual((await mic.handle(raw, sig)).status, 202);
    const again = await mic.handle(raw, sig);
    assert.strictEqual(again.status, 200);
    assert.strictEqual(again.body.repeat, true);
    assert.strictEqual(queued.length, 1);
    queued[0].onDone(new Error('too late'));
    assert.strictEqual((await mic.handle(raw, sig)).body.state, 'not aired: too late');
  });

  await run('no stream, no voice; a failed voice can be tried again', async () => {
    const down = rig({ running: false });
    const [raw, sig] = signed(good());
    assert.strictEqual((await down.mic.handle(raw, sig)).status, 503);
    assert.strictEqual(down.voiced.length, 0);
    assert.strictEqual((await rig({ noStream: true }).mic.handle(raw, sig)).status, 503);
    const bad = rig({ ttsFails: true });
    assert.strictEqual((await bad.mic.handle(raw, sig)).status, 502);
    assert.strictEqual((await bad.mic.handle(raw, sig)).status, 502);
    assert.strictEqual(bad.voiced.length, 2);
    assert.strictEqual(bad.mic.status().waiting, 0);
  });

  await run('no more than a few lines wait between two songs', async () => {
    const { mic, queued } = rig();
    for (let i = 0; i < MAX_WAITING; i++) {
      const [raw, sig] = signed(good({ id: `line-${i}` }));
      assert.strictEqual((await mic.handle(raw, sig)).status, 202);
    }
    const [raw, sig] = signed(good({ id: 'one-too-many' }));
    assert.strictEqual((await mic.handle(raw, sig)).status, 429);
    queued[0].onDone(null);
    assert.strictEqual((await mic.handle(raw, sig)).status, 202);
  });

  await run('the routes: signed POST in, status and the keeping out', async () => {
    const setupRoutes = require(path.join(ROOT, 'server/routes'));
    const { SaidOnAir } = require(path.join(ROOT, 'server/said-on-air'));
    const fs = require('fs'); const os = require('os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'city-mic-'));
    const clip = path.join(tmp, 'dj_1.mp3'); fs.writeFileSync(clip, Buffer.alloc(900, 3));
    const said = new SaidOnAir({ dir: path.join(tmp, 'said') });
    said.keep({ text: 'Good evening, city.', speaker: 'Kannaka (live from the Listening Room)', composer: 'Kannaka herself', source: 'room', audio: clip, ref: 'r1' });
    said.keep({ text: 'Up next, a slow one.', composer: 'voice-dj (template)' });
    const { mic, queued } = rig();
    const noop = () => {};
    const deps = {
      djEngine: { state: {}, getNowPlaying: () => ({}), getSchedule: () => [], getPlaylist: () => [], getRecentHistory: () => [], getCurrentBlock: () => '' },
      perception: {}, nats: {}, flux: {}, live: {}, voiceDJ: { isEnabled: () => true }, syncManager: {}, voteManager: {}, webrtcSignaling: {}, musicGen: {},
      broadcast: noop, floor: {}, config: { baseDir: tmp, voiceDir: tmp, getMusicDir: () => tmp }, cityMic: mic, saidOnAir: said,
    };
    const server = http.createServer(setupRoutes(deps));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const [raw] = signed(good());
      const live = signBridge(raw, SECRET, Math.floor(Date.now() / 1000));
      // The route's clock is the real one; the rig's is fixed, so sign for the rig.
      const post = (sig) => fetch(`${base}/api/city/mic`, { method: 'POST', headers: { 'x-kax-signature': sig, 'content-type': 'application/json' }, body: raw });
      assert.strictEqual((await post(live)).status, 401);
      const ok = await post(signed(good())[1]);
      assert.strictEqual(ok.status, 202);
      assert.strictEqual(queued.length, 1);
      assert.deepStrictEqual(await (await fetch(`${base}/api/city/mic/status`)).json(), { enabled: true, streaming: true, waiting: 1 });

      const list = await (await fetch(`${base}/api/said?limit=5`)).json();
      assert.deepStrictEqual(list.lines.map((l) => [l.text, l.source]), [['Up next, a slow one.', 'composed'], ['Good evening, city.', 'room']]);
      assert.ok(list.sources.room && list.sources.composed && list.sources.script);
      assert.ok(!JSON.stringify(list).includes('"ref"'));
      const room = await (await fetch(`${base}/api/said?source=room`)).json();
      assert.strictEqual(room.lines.length, 1);
      const audio = await fetch(base + room.lines[0].audioUrl);
      assert.strictEqual(audio.status, 200);
      assert.strictEqual((await audio.arrayBuffer()).byteLength, 900);
      assert.strictEqual((await fetch(`${base}/audio-said/..%2Findex.jsonl`)).status, 404);
      assert.strictEqual((await fetch(`${base}/audio-said/index.jsonl`)).status, 404);
    } finally {
      if (server.closeAllConnections) server.closeAllConnections();
      server.close();
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    }
  });

  if (failed) { console.error(`\n${failed} test(s) failed`); process.exit(1); }
  console.log('\nAll city-mic tests passed');
  // Let the sockets close before leaving (a hard exit here trips libuv on Windows).
  setTimeout(() => process.exit(0), 300).unref();
})();
