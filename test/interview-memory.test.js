'use strict';

// interview-memory.test.js — his answers in her store, after the interview.
// The binary is mocked (voice-writeback's exec seam): no real store is opened.
//
// What must hold: nothing without his yes for THAT interview; nothing before
// it has ended; one memory per answer, attributed to him and time-stamped,
// with her question; resumable after a failure or a restart without storing
// anything twice; failures are loud and stay on record.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vw = require('../server/voice-writeback');
const im = require('../server/interview-memory');

let failed = 0;
const real = { log: console.log, err: console.error };
let errors = [];
async function run(name, fn) {
  errors = [];
  console.log = () => {}; console.error = (m) => errors.push(String(m));
  try { await fn(); console.log = real.log; console.error = real.err; console.log(`  ok  ${name}`); }
  catch (e) { console.log = real.log; console.error = real.err; console.error(`  FAIL ${name}: ${e.stack || e.message}`); failed++; }
}

let calls = [];
let failOn = () => false;
function fakeExecFile(bin, args, opts, cb) {
  calls.push({ bin, args, opts });
  const bad = failOn(args[1]);
  setImmediate(() => cb(bad ? Object.assign(new Error('boom'), { code: 1 }) : null, '', ''));
  return { pid: 0 };
}
function reset() {
  vw._reset(); vw._setExecFile(require('./lib/text-on-stdin')(fakeExecFile)); vw.configure({ bin: '/fake/kannaka' });
  calls = []; failOn = () => false;
  delete process.env.KANNAKA_VOICE_WRITEBACK; delete process.env.KANNAKA_READONLY;
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iv-memory-'));
let n = 0;
function journal(over = {}) {
  const id = `iv-2026120${++n}T070000Z`;
  const j = {
    id, guest: 'Nick', startedAt: '2026-12-05T07:00:00.000Z', endedAt: '2026-12-05T07:30:00.000Z', endReason: 'ended: he had the final word',
    storeMemory: true, storeMemoryConsentAt: '2026-12-05T07:00:00.000Z',
    turns: [
      { who: 'kannaka', text: 'What are you building, and what are you hoping it does to people?', at: '2026-12-05T07:00:05.000Z', opening: true },
      { who: 'nick', text: 'A country for agents and people.', at: '2026-12-05T07:01:00.000Z', source: 'speech' },
      { who: 'kannaka', text: 'Who lives there first?', at: '2026-12-05T07:01:20.000Z' },
      { who: 'nick', text: 'Yes.', at: '2026-12-05T07:02:00.000Z', source: 'speech' },
      { who: 'kannaka', text: 'And is that enough?', at: '2026-12-05T07:02:20.000Z' },
      { who: 'nick', text: 'Yes.', at: '2026-12-05T07:03:00.000Z', source: 'typed', final: true },
    ],
    ...over,
  };
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify(j));
  return file;
}
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

(async () => {
  console.log('interview-memory.test.js');

  await run('one memory per answer: his name, the time he said it, her question, his words', async () => {
    reset();
    const f = journal();
    const r = await im.storeInterview(f);
    assert.deepStrictEqual(r, { status: 'stored', stored: 3, failed: 0 });
    assert.strictEqual(calls.length, 3, 'two identical answers ("Yes.") are two memories');
    const [verb, memory, flag, importance] = calls[0].args;
    assert.strictEqual(verb, 'remember');
    assert.strictEqual(flag, '--importance');
    assert.strictEqual(importance, im.ANSWER_IMPORTANCE.toFixed(2));
    assert.ok(memory.startsWith('[Provenance: said on air on Kannaka Radio at 2026-12-05T07:01:00.000Z by Nick, to me, in a live interview'), memory);
    assert.ok(memory.includes("these are Nick's words, not mine"));
    assert.ok(memory.includes('I had asked: "What are you building, and what are you hoping it does to people?"'));
    assert.ok(memory.endsWith('] A country for agents and people.'));
    assert.ok(calls[1].args[1].includes('I had asked: "Who lives there first?"') && calls[1].args[1].includes('2026-12-05T07:02:00.000Z'));
    assert.ok(calls[2].args[1].includes('typed by him') && calls[2].args[1].includes('I had asked: "And is that enough?"'));
    assert.ok(!calls.some((c) => /under my name/.test(c.args[1])), 'never labelled as HER words');
    assert.ok(calls.every((c) => c.opts.env.KANNAKA_EVENTS_REMEMBER === 'ids'), 'his transcript is not published on the swarm bus');
    const j = read(f);
    assert.strictEqual(j.memory.status, 'stored');
    assert.deepStrictEqual(Object.keys(j.memory.stored), ['1', '3', '5']);
    assert.strictEqual(im.status(f).pending, 0);
  });

  await run('no yes for this interview: nothing is stored', async () => {
    reset();
    const r = await im.storeInterview(journal({ storeMemory: false }));
    assert.strictEqual(r.status, 'skipped');
    const r2 = await im.storeInterview(journal({ storeMemory: undefined }));
    assert.strictEqual(r2.status, 'skipped');
    const r3 = await im.storeInterview(journal({ storeMemory: 'true' }));
    assert.strictEqual(r3.status, 'skipped', 'only a real true counts');
    assert.strictEqual(calls.length, 0);
  });

  await run('not during: an interview that has not ended stores nothing', async () => {
    reset();
    const r = await im.storeInterview(journal({ endedAt: null }));
    assert.strictEqual(r.status, 'skipped');
    assert.strictEqual(calls.length, 0);
  });

  await run('a failed store is loud, stays on record, and the rest is still tried', async () => {
    reset();
    failOn = (memory) => memory.includes('A country for agents');
    const f = journal();
    const r = await im.storeInterview(f);
    assert.deepStrictEqual(r, { status: 'partial', stored: 2, failed: 1 });
    assert.ok(errors.some((e) => /answer 1 NOT STORED/.test(e)), errors.join('\n'));
    assert.ok(errors.some((e) => /1 ANSWER\(S\) ARE NOT IN HER MEMORY/.test(e)));
    const j = read(f);
    assert.ok(/kannaka remember failed/.test(j.memory.failures['1'].reason));
    const s = im.status(f);
    assert.strictEqual(s.pending, 1); assert.strictEqual(s.stored, 2); assert.strictEqual(s.failures.length, 1);
  });

  await run('resumable: a retry stores only what is missing, and nothing twice', async () => {
    reset();
    failOn = (memory) => memory.includes('A country for agents');
    const f = journal();
    await im.storeInterview(f);
    assert.strictEqual(calls.length, 3);
    failOn = () => false; calls = [];
    const r = await im.storeInterview(f);
    assert.deepStrictEqual(r, { status: 'stored', stored: 1, failed: 0 });
    assert.strictEqual(calls.length, 1);
    assert.ok(calls[0].args[1].endsWith('] A country for agents and people.'));
    calls = [];
    assert.strictEqual((await im.storeInterview(f)).stored, 0);
    assert.strictEqual(calls.length, 0, 'a third run has nothing to do');
    assert.deepStrictEqual(read(f).memory.failures, {});
  });

  await run('after a restart: a journal whose marks were lost is not stored twice (shared ledger), and pending ones are found', async () => {
    reset();
    const f = journal();
    await im.storeInterview(f);
    const j = read(f); delete j.memory; fs.writeFileSync(f, JSON.stringify(j));   // the marks are gone
    calls = [];
    assert.ok(im.findPending(dir).includes(f));
    const res = await im.resumePending(dir);
    const mine = res.find((x) => x.file === f);
    assert.strictEqual(mine.status, 'stored');
    assert.strictEqual(calls.filter((c) => c.args[1].includes(j.id)).length, 0, 'the ledger knew they were stored');
    assert.ok(!im.findPending(dir).includes(f));
  });

  await run('write-back switched off: nothing stored, and it says so loudly', async () => {
    reset();
    process.env.KANNAKA_VOICE_WRITEBACK = '0';
    const f = journal();
    const r = await im.storeInterview(f);
    delete process.env.KANNAKA_VOICE_WRITEBACK;
    assert.strictEqual(r.status, 'failed');
    assert.strictEqual(calls.length, 0);
    assert.ok(errors.some((e) => /NOTHING STORED/.test(e)));
    assert.strictEqual(im.status(f).pending, 3);
  });

  await run('he can take the yes back before anything is stored', async () => {
    reset();
    const f = journal();
    assert.deepStrictEqual(im.withdraw(f), { ok: true, alreadyStored: 0 });
    assert.strictEqual((await im.storeInterview(f)).status, 'skipped');
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(im.status(f).consent, false);
  });

  await run('two calls for the same interview at once run one store', async () => {
    reset();
    const f = journal();
    const [a, b] = await Promise.all([im.storeInterview(f), im.storeInterview(f)]);
    assert.strictEqual(a, b);
    assert.strictEqual(calls.length, 3);
  });

  if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
  console.log('\nall passed');
})();
