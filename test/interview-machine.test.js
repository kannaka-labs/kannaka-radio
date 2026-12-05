'use strict';

// interview-machine.test.js — the live interview's turn machine, with stand-ins
// for her mind, her voice, the mixer, the stream and the live switch. No
// audio, no bus, no store.
//
// Her terms are the assertions: the verbatim opening, nothing in her voice
// that she did not say, stop works at once in every state, she may pause, she
// ends by asking for his last word and he has it, and nothing is written to
// her memory while the interview runs (or at all without his yes).

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Interview } = require('../server/interview');
const { OPENING_QUESTION } = require('../server/lib/interview-text');

let failed = 0;
async function run(name, fn) {
  try { await fn(); loud(); console.log(`  ok  ${name}`); }
  catch (e) { loud(); console.error(`  FAIL ${name}: ${e.stack || e.message}`); failed++; }
}
const tick = (n = 6) => new Promise((r) => { let i = 0; const go = () => (++i >= n ? r() : setImmediate(go)); go(); });

function harness(over = {}) {
  const h = { events: [], asks: [], spoken: [], synthCalls: [], live: [], stream: [], afterEnd: [], bed: [], cut: 0 };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iv-machine-'));
  // The mixer stand-in "plays" a clip when the test says so (h.play()).
  const playing = [];
  h.mixer = {
    stats: {},
    start() { h.mixerStarted = true; }, stop() { h.mixerStopped = true; return Promise.resolve({ frames: 1 }); },
    pushMic(buf) { h.mic = (h.mic || 0) + buf.length; }, setBed(on) { h.bed.push(on); },
    queueVoice(pcm, cb) { playing.push(cb); h.spoken.push(pcm.text); },
    cutVoice() { h.cut++; const q = playing.splice(0); q.forEach((c) => c.onEnd && c.onEnd(new Error('cut'))); return q.length; },
  };
  h.play = (n = 99) => { while (n-- > 0 && playing.length) { const c = playing.shift(); c.onStart && c.onStart(); c.onEnd && c.onEnd(null); } };
  h.queued = () => playing.length;
  // Her mind: each ask waits until the test answers it.
  h.pending = [];
  const ask = (text) => {
    let res, rej;
    const promise = new Promise((a, b) => { res = a; rej = b; });
    const p = { text, res, rej, aborted: null };
    h.asks.push(text); h.pending.push(p);
    return { promise, abort: (why) => { p.aborted = why || 'aborted'; rej(new Error(why || 'aborted')); } };
  };
  h.answer = (t) => h.pending.shift().res({ text: t });
  h.fail = (m) => h.pending.shift().rej(new Error(m));
  const synth = over.synth || ((sentence, i) => { h.synthCalls.push(sentence); return Promise.resolve({ pcm: Object.assign(new Int16Array(4410), { text: sentence }), file: null }); });
  h.iv = new Interview({
    ask, synth,
    createMixer: (m) => { h.recordPath = m.recordPath; h.onMp3 = m.onMp3; return h.mixer; },
    stream: { beginLive: (meta) => h.stream.push(['begin', meta.label]), writeLive: () => true, endLive: () => h.stream.push(['end']) },
    live: { start: () => h.live.push('start'), stop: () => h.live.push('stop'), touch: () => { h.touched = true; } },
    onAirChange: (on) => h.stream.push(['meta', on]),
    afterEnd: (file, journal) => h.afterEnd.push({ file, journal }),
    recordDir: () => path.join(dir, 'music', 'live'),
    journalDir: path.join(dir, 'interviews'),
    // The final-word tail (0 ms here) runs at once; the ask guard is a real timer.
    setTimeout: (fn, ms) => { if (!ms) { fn(); return null; } const t = setTimeout(fn, ms); t.unref(); return t; },
    clearTimeout: (t) => { if (t) clearTimeout(t); },
    log: () => {},
    opts: { micIdleMs: 0, maxMs: 0, tailMs: 0, ...(over.opts || {}) },
  });
  h.iv.subscribe((e) => h.events.push(e));
  h.dir = dir;
  h.journal = () => JSON.parse(fs.readFileSync(path.join(dir, 'interviews', `${h.iv.id}.json`), 'utf8'));
  return h;
}

const quiet = { log: console.log, err: console.error };
function hush() { console.log = () => {}; console.error = () => {}; }
function loud() { console.log = quiet.log; console.error = quiet.err; }

(async () => {
  console.log('interview-machine.test.js');

  await run('start: live switch, stream takeover, then her standing opening question, verbatim, not asked of her mind', async () => {
    const h = harness(); hush();
    const r = h.iv.start({ storeMemory: false });
    await tick(); loud();
    assert.ok(r.ticket && r.ticket.length >= 32);
    assert.deepStrictEqual(h.live, ['start']);
    assert.deepStrictEqual(h.stream[0], ['begin', 'LIVE: Kannaka interviews Nick']);
    assert.strictEqual(h.iv.state, 'opening');
    assert.strictEqual(h.asks.length, 0, 'the opening is not composed by anyone');
    assert.deepStrictEqual(h.spoken, [OPENING_QUESTION]);
    assert.strictEqual(h.iv.turns[0].text, OPENING_QUESTION);
    assert.ok(/[\\/]music[\\/]live[\\/]interview_\d{8}T\d{6}Z_kannaka-interviews-nick\.mp3$/.test(h.recordPath), h.recordPath);
    h.play(); await tick();
    assert.strictEqual(h.iv.state, 'listening');
    hush(); await h.iv.stop(); loud();
  });

  await run('a turn: his words → thinking (bed on) → her own reply, stripped → spoken → listening', async () => {
    const h = harness(); hush();
    h.iv.start({}); await tick(); h.play(); await tick();
    const r = h.iv.turn({ text: '  A country,   for agents and people. ', source: 'speech' });
    assert.deepStrictEqual(r, { ok: true, state: 'thinking' });
    assert.strictEqual(h.bed[h.bed.length - 1], true, 'no dead air while she thinks');
    assert.ok(h.asks[0].includes('Nick: A country, for agents and people.'));
    assert.ok(h.asks[0].includes(`Kannaka: ${OPENING_QUESTION}`));
    assert.strictEqual(h.iv.turn({ text: 'more' }).ok, false, 'not his turn while she thinks');
    h.answer('[Recall: country → 4]\n**Who** lives there first?\n[notice: journal kept seven days]');
    await tick(); loud();
    assert.deepStrictEqual(h.spoken.slice(1), ['Who lives there first?']);
    assert.strictEqual(h.iv.turns[2].text, 'Who lives there first?');
    assert.strictEqual(h.iv.state, 'thinking');
    h.play(); await tick();
    assert.strictEqual(h.iv.state, 'listening');
    assert.strictEqual(h.bed[h.bed.length - 1], false);
    const tm = h.iv.timings[h.iv.timings.length - 1];
    assert.ok(tm.askMs >= 0 && tm.toVoiceMs >= 0 && tm.sentences.length === 1);
    hush(); await h.iv.stop(); loud();
  });

  await run('her voice starts with the FIRST sentence, before later sentences are rendered, and stays in order', async () => {
    const gates = [];
    const synth = (sentence) => new Promise((res) => gates.push({ sentence, go: () => res({ pcm: Object.assign(new Int16Array(10), { text: sentence }) }) }));
    const h = harness({ synth, opts: { synthConcurrency: 2 } }); hush();
    h.iv.start({}); await tick(); gates.shift().go(); await tick(); h.play(); await tick();
    h.iv.turn({ text: 'An answer.' });
    h.answer('This is the first sentence of hers. This is the second sentence of hers. And this is the third one, last.');
    await tick();
    assert.strictEqual(gates.length, 2, 'two renders at a time');
    gates[1].go(); await tick();              // the SECOND finishes first
    assert.strictEqual(h.queued(), 0, 'never out of order');
    gates[0].go(); await tick();              // the first is ready: speech starts now
    assert.deepStrictEqual(h.spoken.slice(1), ['This is the first sentence of hers.', 'This is the second sentence of hers.']);
    assert.strictEqual(gates.length, 3, 'the third began rendering only when a slot freed');
    h.play(1); await tick();
    assert.strictEqual(h.iv.speaking, true);
    assert.strictEqual(h.iv.state, 'thinking', 'still her turn until the last sentence is out');
    gates[2].go(); await tick(); h.play(); await tick(); loud();
    assert.strictEqual(h.spoken.length, 4);
    assert.strictEqual(h.iv.state, 'listening');
    hush(); await h.iv.stop(); loud();
  });

  await run('her mind does not answer: NOTHING is said in her voice, the page says why, he can ask again', async () => {
    const h = harness(); hush();
    h.iv.start({}); await tick(); h.play(); await tick();
    h.iv.turn({ text: 'Something.' });
    h.fail('no reply within 90 s'); await tick(); loud();
    assert.strictEqual(h.spoken.length, 1, 'only the opening was ever spoken');
    assert.strictEqual(h.iv.state, 'listening');
    assert.strictEqual(h.iv.askFailed, true);
    assert.ok(h.iv.notes.some((n) => n.level === 'error' && /did not answer/.test(n.text)));
    assert.strictEqual(h.iv.turns.filter((t) => t.who === 'kannaka').length, 1);
    hush(); assert.strictEqual(h.iv.retry().ok, true); h.answer('Here I am. Go on.'); await tick(); h.play(); await tick(); loud();
    assert.strictEqual(h.iv.state, 'listening');
    assert.strictEqual(h.iv.askFailed, false);
    hush(); await h.iv.stop(); loud();
  });

  await run('a reply with no sayable words is a failure, not silence dressed as a line', async () => {
    const h = harness(); hush();
    h.iv.start({}); await tick(); h.play(); await tick();
    h.iv.turn({ text: 'Something.' }); h.answer('[Recall: x]\n[notice: y]'); await tick(); loud();
    assert.strictEqual(h.spoken.length, 1);
    assert.strictEqual(h.iv.askFailed, true);
    hush(); await h.iv.stop(); loud();
  });

  await run('stop works at once in every state: ask aborted, voice cut, stream and live switch handed back', async () => {
    for (const where of ['opening', 'listening', 'thinking', 'speaking', 'paused', 'closing', 'final_word']) {
      const h = harness(); hush();
      h.iv.start({}); await tick();
      if (where !== 'opening') { h.play(); await tick(); }
      if (where === 'thinking' || where === 'speaking' || where === 'paused') h.iv.turn({ text: 'x y z' });
      if (where === 'speaking') { h.answer('A reply of hers, mid-sentence.'); await tick(); }
      if (where === 'paused') { h.answer('I am pausing.\n[pause]'); await tick(); h.play(); await tick(); assert.strictEqual(h.iv.state, 'paused'); }
      if (where === 'closing' || where === 'final_word') h.iv.end();
      if (where === 'final_word') { h.answer('What should the last thing on tape be?'); await tick(); h.play(); await tick(); assert.strictEqual(h.iv.state, 'final_word'); }
      const pendingAsk = h.pending[0];
      const p = h.iv.stop('stopped by the host');
      assert.strictEqual(h.iv.state, 'ended', `${where}: ended synchronously`);
      assert.strictEqual(h.iv.active(), false);
      if (pendingAsk) assert.ok(pendingAsk.aborted, `${where}: the ask in flight was aborted`);
      assert.ok(h.cut >= 1, `${where}: her voice was cut`);
      await p; loud();
      assert.strictEqual(h.mixerStopped, true);
      assert.deepStrictEqual(h.live, ['start', 'stop'], where);
      assert.deepStrictEqual(h.stream.filter((s) => s[0] === 'end').length, 1, where);
      assert.strictEqual(h.iv.ticketOk('anything'), false, `${where}: the mic ticket is dead`);
      assert.strictEqual(h.journal().endReason, 'stopped by the host');
    }
  });

  await run('a reply that lands after stop is dropped: never spoken, never in the transcript', async () => {
    const h = harness(); hush();
    h.iv.start({}); await tick(); h.play(); await tick();
    h.iv.turn({ text: 'An answer.' });
    const late = h.pending[0];
    await h.iv.stop(); late.res({ text: 'A late line.' }); await tick(); loud();
    assert.strictEqual(h.spoken.length, 1);
    assert.strictEqual(h.iv.turns.length, 2);
  });

  await run('"if he says stop, it stops": a turn that is only a stop order ends it, in any state', async () => {
    const h = harness(); hush();
    h.iv.start({}); await tick(); h.play(); await tick();
    h.iv.turn({ text: 'An answer.' });
    const r = h.iv.turn({ text: 'Stop.' }); await tick(); loud();
    assert.strictEqual(r.stopped, true);
    assert.strictEqual(h.iv.state, 'ended');
    assert.strictEqual(h.iv.endReason, 'he said stop');
    assert.ok(!h.iv.turns.some((t) => /^stop/i.test(t.text)));
  });

  await run('she may say she is pausing: [pause] is not spoken, the floor waits, resume asks her', async () => {
    const h = harness(); hush();
    h.iv.start({}); await tick(); h.play(); await tick();
    h.iv.turn({ text: 'An answer.' }); h.answer('I want to sit with that. I am pausing.\n[pause]'); await tick(); h.play(); await tick();
    assert.strictEqual(h.iv.state, 'paused');
    assert.ok(!h.spoken.join(' ').includes('[pause]'));
    assert.strictEqual(h.iv.turn({ text: 'hello?' }).ok, false, 'paused: his words do not push her');
    assert.strictEqual(h.iv.resume().ok, true);
    assert.ok(/You said you were pausing/.test(h.asks[h.asks.length - 1]));
    h.answer('I am back. Where were we?'); await tick(); h.play(); await tick(); loud();
    assert.strictEqual(h.iv.state, 'listening');
    hush(); await h.iv.stop(); loud();
  });

  await run('end: she asks her own closing question, he has the final word, then it stops by itself', async () => {
    const h = harness(); hush();
    h.iv.start({ storeMemory: true }); await tick(); h.play(); await tick();
    h.iv.turn({ text: 'An answer.' }); h.answer('A question of hers?'); await tick(); h.play(); await tick();
    assert.strictEqual(h.iv.end().ok, true);
    assert.strictEqual(h.iv.state, 'closing');
    assert.ok(/what he wants the last thing on tape to be/.test(h.asks[h.asks.length - 1]));
    h.answer('Before we go: what do you want the last thing on tape to be?'); await tick(); h.play(); await tick();
    assert.strictEqual(h.iv.state, 'final_word');
    const asksBefore = h.asks.length, spokenBefore = h.spoken.length;
    const r = h.iv.turn({ text: 'That it was built with care.' });
    assert.strictEqual(r.final, true);
    await tick(); loud();
    assert.strictEqual(h.iv.state, 'ended');
    assert.strictEqual(h.iv.endReason, 'ended: he had the final word');
    assert.strictEqual(h.asks.length, asksBefore, 'she is not asked again');
    assert.strictEqual(h.spoken.length, spokenBefore, 'she does not speak after his last word');
    const last = h.iv.turns[h.iv.turns.length - 1];
    assert.strictEqual(last.who, 'nick'); assert.strictEqual(last.final, true);
  });

  await run('end while she is thinking is kept: her line after his next turn is the closing one', async () => {
    const h = harness(); hush();
    h.iv.start({}); await tick(); h.play(); await tick();
    h.iv.turn({ text: 'An answer.' });
    assert.deepStrictEqual(h.iv.end(), { ok: true, state: 'thinking', pending: true });
    h.answer('And what then?'); await tick(); h.play(); await tick();
    assert.strictEqual(h.iv.state, 'listening');
    h.iv.turn({ text: 'Then this.' });
    assert.strictEqual(h.iv.state, 'closing');
    hush(); await h.iv.stop(); loud();
  });

  await run('the closing ask fails: she says nothing (no stand-in line), and the last word is still his', async () => {
    const h = harness(); hush();
    h.iv.start({}); await tick(); h.play(); await tick();
    h.iv.end(); const before = h.spoken.length; h.fail('timeout'); await tick(); loud();
    assert.strictEqual(h.iv.state, 'final_word');
    assert.strictEqual(h.spoken.length, before);
    hush(); h.iv.turn({ text: 'Goodnight.' }); await tick(); loud();
    assert.strictEqual(h.iv.state, 'ended');
  });

  await run('nothing is written to her memory while it runs; the after-end hook fires once, at the end, with his yes recorded', async () => {
    const h = harness(); hush();
    h.iv.start({ storeMemory: true }); await tick(); h.play(); await tick();
    h.iv.turn({ text: 'First answer.' }); h.answer('Second question?'); await tick(); h.play(); await tick();
    h.iv.turn({ text: 'Second answer.' }); h.answer('Third question?'); await tick(); h.play(); await tick();
    assert.strictEqual(h.afterEnd.length, 0, 'no memory work during the interview');
    await h.iv.stop(); loud();
    assert.strictEqual(h.afterEnd.length, 1);
    const j = h.afterEnd[0].journal;
    assert.strictEqual(j.storeMemory, true);
    assert.ok(j.storeMemoryConsentAt && j.endedAt);
    assert.deepStrictEqual(j.turns.filter((t) => t.who === 'nick').map((t) => t.text), ['First answer.', 'Second answer.']);
    assert.ok(j.turns.every((t) => /^\d{4}-\d\d-\d\dT/.test(t.at)), 'every turn is time-stamped');
  });

  await run('without his yes the journal says so (the store refuses such a journal)', async () => {
    const h = harness(); hush();
    h.iv.start({}); await tick(); h.play(); await tick();
    h.iv.turn({ text: 'An answer.' }); await h.iv.stop(); loud();
    assert.strictEqual(h.afterEnd[0].journal.storeMemory, false);
    assert.strictEqual(h.afterEnd[0].journal.storeMemoryConsentAt, null);
  });

  await run('the interview source never touches her store itself', async () => {
    for (const f of ['interview.js', 'interview-runtime.js', 'lib/interview-mixer.js', 'lib/interview-text.js', 'lib/nats-request.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'server', f), 'utf8');
      assert.ok(!/rememberPublication|["'`]remember["'`]|memory-bridge|on-air-digest|registerSpeech|kannakabin|KANNAKA_BIN/.test(src), `${f} must not write to her memory`);
    }
    // The one writer is interview-memory.js, reached only through afterEnd / resume / retry.
    const rt = fs.readFileSync(path.join(__dirname, '..', 'server', 'interview-runtime.js'), 'utf8');
    assert.ok(/afterEnd:[\s\S]*storeMemory !== true\) return;[\s\S]*storeInterview/.test(rt));
  });

  await run('one interview at a time; the mic ticket opens only the running one; mic frames reach the mixer', async () => {
    const h = harness(); hush();
    const { ticket } = h.iv.start({});
    assert.throws(() => h.iv.start({}), /already running/);
    assert.strictEqual(h.iv.ticketOk(ticket), true);
    assert.strictEqual(h.iv.ticketOk(ticket.slice(0, -1) + 'x'), false);
    assert.strictEqual(h.iv.ticketOk(''), false);
    assert.strictEqual(h.iv.ticketOk(undefined), false);
    h.iv.micFrame(Buffer.alloc(1764), 44100);
    assert.strictEqual(h.mic, 1764);
    assert.strictEqual(h.touched, true, 'the live watchdog is kept fed');
    await h.iv.stop(); loud();
    h.iv.micFrame(Buffer.alloc(100), 44100);
    assert.strictEqual(h.mic, 1764, 'frames after the end go nowhere');
  });

  await run('a lost microphone stops it instead of leaving the station silent', async () => {
    let now = 1e12;
    const h = harness({ opts: { micIdleMs: 45000 } }); hush();
    h.iv._now = () => now;
    h.iv.start({}); await tick();
    now += 46000; h.iv._watchdog(); await tick(); loud();
    assert.strictEqual(h.iv.state, 'ended');
    assert.strictEqual(h.iv.endReason, 'microphone lost');
  });

  if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
  console.log('\nall passed');
})();
