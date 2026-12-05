'use strict';

// interview-routes-auth.test.js — every /api/interview/* route is behind the
// operator token (the same gate as /api/live/start since #430), and the
// microphone socket is a microphone only with the running interview's ticket.
// As in admin-gates-public-mutators.test.js, what is asserted is that the
// SIDE EFFECT did not happen.

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const setupRoutes = require('../server/routes');
const { createInterviewRuntime } = require('../server/interview-runtime');

const noop = () => {};
let failed = 0;
const real = { log: console.log, err: console.error, warn: console.warn };
async function run(name, fn) {
  console.log = noop; console.error = noop; console.warn = noop;
  try { await fn(); Object.assign(console, { log: real.log, error: real.err, warn: real.warn }); console.log(`  ok  ${name}`); }
  catch (e) { Object.assign(console, { log: real.log, error: real.err, warn: real.warn }); console.error(`  FAIL ${name}: ${e.stack || e.message}`); failed++; }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iv-routes-'));
process.env.INTERVIEW_BED = 'none';
process.env.INTERVIEW_MEMORY_RESUME_DELAY_MS = '3600000';

function world() {
  const w = { fired: [], asks: 0 };
  const live = { state: { active: false }, start: () => { live.state.active = true; w.fired.push('live-start'); }, stop: () => { live.state.active = false; w.fired.push('live-stop'); }, touch: noop, getStatus: () => ({}) };
  w.runtime = createInterviewRuntime({
    live, getIcecastSource: () => null, getMusicDir: () => path.join(tmp, 'music'), voiceDir: path.join(tmp, 'voice'),
    journalDir: path.join(tmp, 'interviews'),
    ask: () => { w.asks++; return { promise: new Promise(noop), abort: noop }; },
    synth: () => Promise.resolve({ pcm: new Int16Array(882) }),
  });
  // No ffmpeg in a unit test: the mixer is a stand-in.
  w.runtime.interview._d.createMixer = () => ({ stats: {}, start: noop, stop: () => Promise.resolve({}), pushMic: (b) => { w.mic = (w.mic || 0) + b.length; }, setBed: noop, queueVoice: (p, c) => { c.onStart(); c.onEnd(null); }, cutVoice: () => 0 });
  w.handler = setupRoutes({
    djEngine: { state: { channel: 'dj' }, userQueue: [], getState: () => ({}) },
    perception: {}, nats: { connected: false, publish: noop }, flux: { publishLiveStatus: noop },
    live, interviewRuntime: w.runtime, voiceDJ: {}, syncManager: {}, voteManager: {}, webrtcSignaling: {}, musicGen: {},
    broadcast: noop, floor: {}, config: { spaPath: __dirname, getMusicDir: () => tmp, baseDir: tmp }, gsHub: null,
  });
  return w;
}

function call(handler, method, p, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const data = body ? JSON.stringify(body) : '';
      const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) };
      if (token) headers.authorization = `Bearer ${token}`;
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: p, method, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => { server.close(); let j = null; const t = Buffer.concat(chunks).toString(); try { j = JSON.parse(t); } catch (_) {} resolve({ status: res.statusCode, json: j, text: t }); });
      });
      req.on('error', (e) => { server.close(); reject(e); });
      req.end(data);
    });
  });
}

const ROUTES = [
  ['GET', '/api/interview/status'], ['GET', '/api/interview/clip?seq=1'],
  ['POST', '/api/interview/start'], ['POST', '/api/interview/turn'], ['POST', '/api/interview/retry'],
  ['POST', '/api/interview/resume'], ['POST', '/api/interview/end'], ['POST', '/api/interview/stop'],
  ['POST', '/api/interview/memory'], ['POST', '/api/interview/anything-else'], ['GET', '/api/interview/'],
];
const TOKEN = 'test-operator-token-0123456789';

(async () => {
  console.log('interview-routes-auth.test.js');

  await run('no token configured: every route refuses (503), nothing starts', async () => {
    delete process.env.RADIO_ADMIN_TOKEN;
    const w = world();
    for (const [m, p] of ROUTES) {
      const r = await call(w.handler, m, p, { token: 'anything', body: m === 'POST' ? { text: 'hi', storeMemory: true } : undefined });
      assert.strictEqual(r.status, 503, `${m} ${p} → ${r.status}`);
    }
    assert.deepStrictEqual(w.fired, []);
    assert.strictEqual(w.runtime.interview.active(), false);
  });

  await run('no token, or a wrong one: every route is 401 and has no side effect', async () => {
    process.env.RADIO_ADMIN_TOKEN = TOKEN;
    const w = world();
    for (const token of [undefined, 'wrong', TOKEN.slice(0, -1), TOKEN + 'x']) {
      for (const [m, p] of ROUTES) {
        const r = await call(w.handler, m, p, { token, body: m === 'POST' ? { text: 'hi', storeMemory: true, action: 'retry' } : undefined });
        assert.strictEqual(r.status, 401, `${m} ${p} with ${token ? 'a wrong token' : 'no token'} → ${r.status}`);
        assert.ok(!/ticket|turns/.test(r.text), 'a refusal leaks nothing');
      }
    }
    assert.deepStrictEqual(w.fired, []);
    assert.strictEqual(w.runtime.interview.active(), false);
    assert.strictEqual(w.asks, 0);
  });

  await run('a running interview cannot be read, steered or stopped without the token', async () => {
    process.env.RADIO_ADMIN_TOKEN = TOKEN;
    const w = world();
    const s = await call(w.handler, 'POST', '/api/interview/start', { token: TOKEN, body: {} });
    assert.strictEqual(s.status, 200);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(w.runtime.interview.state, 'listening');
    for (const [m, p] of ROUTES) {
      const r = await call(w.handler, m, p, { body: { text: 'stop' } });
      assert.strictEqual(r.status, 401, `${m} ${p}`);
    }
    assert.strictEqual(w.runtime.interview.state, 'listening', 'an anonymous "stop" turn did not stop it');
    assert.strictEqual(w.runtime.interview.turns.length, 1);
    assert.strictEqual(w.asks, 0);
    await w.runtime.interview.stop();
  });

  await run('with the token the flow works; start hands out the mic ticket; status carries it only while on air', async () => {
    process.env.RADIO_ADMIN_TOKEN = TOKEN;
    const w = world();
    const s = await call(w.handler, 'POST', '/api/interview/start', { token: TOKEN, body: { storeMemory: false } });
    assert.strictEqual(s.status, 200);
    assert.ok(s.json.ticket && s.json.id);
    assert.deepStrictEqual(w.fired, ['live-start']);
    assert.strictEqual((await call(w.handler, 'POST', '/api/interview/start', { token: TOKEN, body: {} })).status, 409, 'one at a time');
    const st = await call(w.handler, 'GET', '/api/interview/status', { token: TOKEN });
    assert.strictEqual(st.json.ticket, s.json.ticket);
    assert.strictEqual(st.json.storeMemory, false);
    const t = await call(w.handler, 'POST', '/api/interview/turn', { token: TOKEN, body: { text: 'An answer.', source: 'typed' } });
    assert.strictEqual(t.status, 200);
    assert.strictEqual(w.asks, 1);
    assert.strictEqual((await call(w.handler, 'POST', '/api/interview/turn', { token: TOKEN, body: { text: 'again' } })).status, 409);
    const stop = await call(w.handler, 'POST', '/api/interview/stop', { token: TOKEN });
    assert.strictEqual(stop.json.state, 'ended');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(w.fired, ['live-start', 'live-stop']);
    assert.strictEqual((await call(w.handler, 'GET', '/api/interview/status', { token: TOKEN })).json.ticket, null);
  });

  await run('the microphone socket: no ticket, no microphone; frames from a stranger are not consumed', async () => {
    process.env.RADIO_ADMIN_TOKEN = TOKEN;
    const w = world();
    const sock = () => { const s = { sent: [], readyState: 1, send: (m) => s.sent.push(JSON.parse(m)), on: noop }; return s; };
    const before = sock();
    assert.strictEqual(w.runtime.attachSocket(before, { type: 'interview_mic', ticket: 'x' }), false, 'nothing is running');
    const s = await call(w.handler, 'POST', '/api/interview/start', { token: TOKEN, body: {} });
    const stranger = sock();
    for (const bad of [undefined, {}, { ticket: '' }, { ticket: 'guess' }, { ticket: TOKEN }, { ticket: s.json.ticket.slice(1) + 'a' }]) {
      assert.strictEqual(w.runtime.attachSocket(stranger, bad), false);
    }
    assert.strictEqual(stranger.sent[0].type, 'interview_mic_denied');
    assert.strictEqual(w.runtime.binaryFrame(stranger, Buffer.alloc(1764)), false, 'not consumed: it is not a microphone');
    assert.strictEqual(w.mic, undefined);
    const host = sock();
    assert.strictEqual(w.runtime.attachSocket(host, { type: 'interview_mic', ticket: s.json.ticket, rate: 48000 }), true);
    assert.strictEqual(host.sent[0].type, 'interview_mic_ok');
    assert.strictEqual(w.runtime.binaryFrame(host, Buffer.alloc(1764)), true);
    assert.strictEqual(w.mic, 1764);
    assert.ok(!stranger.sent.some((m) => m.type === 'interview_event'), 'events go to the host socket only');
    await w.runtime.interview.stop();
    assert.strictEqual(w.runtime.binaryFrame(host, Buffer.alloc(1764)), true, 'after the end its frames are swallowed, never passed to the old live path');
    assert.strictEqual(w.mic, 1764);
    assert.strictEqual(w.runtime.attachSocket(sock(), { ticket: s.json.ticket }), false, 'the ticket died with the interview');
  });

  await run('the host page is a static file with no secret in it', async () => {
    const w = world();
    const r = await call(w.handler, 'GET', '/interview');
    assert.strictEqual(r.status, 200);
    assert.ok(/Start interview/.test(r.text));
    assert.ok(!r.text.includes(TOKEN));
    const html = fs.readFileSync(path.join(__dirname, '..', 'workspace', 'interview.html'), 'utf8');
    assert.ok(!/Bearer [A-Za-z0-9_\-]{16,}/.test(html));
    // Every call the page makes goes through the one function that sends the token.
    assert.ok(!/fetch\("\/api\/interview\/(?!clip)[a-z]/.test(html));
  });

  delete process.env.RADIO_ADMIN_TOKEN;
  if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
  console.log('\nall passed');
  process.exit(0);
})();
