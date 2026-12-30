'use strict';

// text-off-argv.test.js: what the radio stores in or asks of kannaka is on no
// command line, in no environment, in no temporary file and in no log.
//
// Real child processes. The kannaka is a stand-in that writes down its own
// command line and environment as the system shows them (/proc on Linux) and
// what came on its standard input. KANNAKA_TEST_BIN runs the storing checks
// against a real binary too, on a store of its own with no bus. All made up.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const WORD = 'plumkettle';
const TEXT = `The ${WORD} quay is quiet at noon.`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'text-off-argv-'));
const BIN = path.join(dir, 'kannaka');
const SEEN = path.join(dir, 'seen.ndjson');
fs.writeFileSync(BIN, `#!${process.execPath}
const fs = require('fs');
const proc = (f, or) => { try { return fs.readFileSync('/proc/self/' + f, 'utf8'); } catch { return or; } };
const row = { argv: proc('cmdline', process.argv.join('\\0')), environ: proc('environ', JSON.stringify(process.env)) };
const mode = process.env.FAKE_MODE || '';
if (mode !== 'deaf') row.stdin = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(SEEN)}, JSON.stringify(row) + '\\n');
if (mode === 'old') { console.error(process.argv[2] === '--stdin' ? "error: unexpected argument '--stdin' found" : process.argv[2] + ': unknown flag: --stdin\\nUsage: kannaka'); process.exit(2); }
if (mode === 'deaf') process.exit(1);
console.log(process.argv[2] === 'recall' ? '[]' : mode === 'answer' ? 'The quay is quiet at noon and the boats are in, one by one.' : '6d0f8a52-0000-4000-8000-000000000000');
`, { mode: 0o755 });
const seen = () => (fs.existsSync(SEEN) ? fs.readFileSync(SEEN, 'utf8').trim().split('\n').map(JSON.parse) : []);

let failed = 0;
async function run(name, fn) {
  fs.rmSync(SEEN, { force: true });
  try { await fn(); console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}: ${e.message}`); failed++; }
}

// remember-said.js as the city runs it.
let n = 0;
function said(record, env = {}, args = ['--stdin-json']) {
  const tmp = path.join(dir, `tmp-${n++}`);
  fs.mkdirSync(tmp);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/remember-said.js'), ...args], {
    input: typeof record === 'string' ? record : JSON.stringify(record), encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: tmp, KANNAKA_BIN: BIN, KANNAKA_VOICE_WRITEBACK_LEDGER: path.join(tmp, '..', `ledger-${n}.jsonl`), ...env },
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}`, tmp: fs.readdirSync(tmp) };
}

async function main() {
  if (process.platform === 'win32') { console.log('text-off-argv.test.js: skipped (its stand-in is a #! script)'); return; }
  console.log('text-off-argv.test.js');

  await run('remember-said --stdin-json: stored whole, and nowhere to be read', () => {
    const r = said({ text: TEXT, surface: 'KAX City: cafe, arcade', composer: 'a test', context: `${WORD} context`, importance: 0.4, private: true });
    assert.strictEqual(r.code, 0, r.out);
    const [c] = seen();
    assert.ok(c.stdin.startsWith('[Provenance: said in a private message under my name on KAX City: cafe, arcade at '), c.stdin);
    assert.ok(c.stdin.includes(TEXT) && c.stdin.includes(`${WORD} context`));
    assert.ok(/remember\0--stdin\0--importance\0/.test(c.argv), c.argv);
    assert.ok(!c.argv.includes(WORD), 'on the command line');
    assert.ok(!c.environ.includes(WORD), 'in the environment');
    assert.ok(c.environ.includes('KANNAKA_EVENTS_REMEMBER=ids'), 'a private message stays off the bus');
    assert.ok(!r.out.includes(WORD), `in the log: ${r.out}`);
    assert.deepStrictEqual(r.tmp, [], 'a temporary file was left');
    assert.ok(!fs.readFileSync(path.join(dir, `ledger-${n}.jsonl`), 'utf8').includes(WORD), 'in the ledger');
  });

  await run('a kannaka too old for it: exit 3, said plainly, one try, never the command line', () => {
    const r = said({ text: TEXT, surface: 'x' }, { FAKE_MODE: 'old' });
    assert.strictEqual(r.code, 3, r.out);
    assert.ok(/too old to take text on standard input/.test(r.out) && !r.out.includes(WORD), r.out);
    assert.strictEqual(seen().length, 1);
    assert.ok(!seen()[0].argv.includes(WORD));
    // Not marked stored: the same words go in once kannaka is updated.
    assert.strictEqual(said({ text: TEXT, surface: 'x' }, { KANNAKA_VOICE_WRITEBACK_LEDGER: path.join(dir, `ledger-${n}.jsonl`) }).code, 0);
  });

  await run('a kannaka that stops without reading is a failure, not a crash', () => {
    const r = said({ text: `${WORD} `.repeat(500), surface: 'x' }, { FAKE_MODE: 'deaf' });
    assert.strictEqual(r.code, 1, r.out);
    assert.ok(/kannaka remember failed: 1/.test(r.out) && !r.out.includes(WORD), r.out);
  });

  await run('unusable input is refused without repeating it', () => {
    for (const [input, args] of [[`{"text": "${WORD}`], ['["x"]'], ['', undefined], [{ surface: 'x' }], [{ text: TEXT }], [{ text: TEXT, surface: 'x', private: 'yes' }],
      [{ text: TEXT, surface: 'x', importance: 4 }], [{ text: TEXT, surface: 7 }], [{ text: TEXT, surface: 'x' }, ['--stdin-json', '--surface', 'y']]]) {
      const r = said(input, {}, args);
      assert.strictEqual(r.code, 2, `${JSON.stringify(input)}: ${r.out}`);
      assert.ok(!r.out.includes(WORD), r.out);
    }
    assert.strictEqual(seen().length, 0);
  });

  await run('every recall and remember of the server and the loops', async () => {
    process.env.KANNAKA_BIN = BIN;
    const bridge = require(path.join(ROOT, 'memory-bridge'));
    bridge.configure({ bin: BIN });
    const { VoiceDJ } = require(path.join(ROOT, 'server/voice-dj'));
    await bridge.recallSimilarTracks(TEXT);
    await bridge.storeTrackMemory({ title: WORD, album: 'made up' }, { rms_energy: 0.1 });
    await require(path.join(ROOT, 'server/lib/oration-thread')).recallFromStore(BIN, TEXT);
    await require(path.join(ROOT, 'scripts/lib/kannaka-reply')).scoreResonance(TEXT);
    await VoiceDJ.prototype._recallMemory.call({ _kannakabin: BIN }, TEXT);
    const rows = seen();
    assert.strictEqual(rows.length, 5);
    for (const r of rows) assert.ok(r.stdin.includes(WORD) && !r.argv.includes(WORD) && !r.environ.includes(WORD), r.argv);
  });

  // Every way the radio asks, with what each hands to kannaka.
  const { execAsk, execWithText, _reset } = require(path.join(ROOT, 'server/lib/kannaka-stdin'));
  const { PeaceOration } = require(path.join(ROOT, 'server/peace-oration'));
  const helpers = require(path.join(ROOT, 'server/lib/scheduler-helpers'));
  const { inboxSend } = require(path.join(ROOT, 'server/agent-endpoint'));
  const call = (f, ...a) => new Promise((ok) => f(...a, (err, stdout) => ok({ err, stdout })));
  const asks = {
    'the composers': () => helpers.composeViaKannakaAsk(BIN, TEXT, { retries: 0 }),
    'the showcase': () => PeaceOration.prototype._askWithRetry.call({ _kannakabin: BIN }, TEXT, { attempts: 1, minLen: 1, recallQuery: WORD }),
    'the DJ': () => { process.env.KANNAKA_DJ_LLM_PROVIDER = 'x'; const { VoiceDJ } = require(path.join(ROOT, 'server/voice-dj')); return VoiceDJ.prototype._askKannaka.call({ _kannakabin: BIN }, TEXT, 10000, WORD); },
    'a reply loop': () => require(path.join(ROOT, 'scripts/lib/kannaka-reply')).draftReply(TEXT, 'peer', 'mastodon'),
    'the Bluesky loop': () => require(path.join(ROOT, 'scripts/bluesky-reply-loop')).draftReply(TEXT, 'peer'),
    'a message to an agent': () => inboxSend({ to: 'peer', verb: 'say', args: { text: TEXT }, from: 'radio' }),
    research: () => call(execWithText, BIN, 'research', TEXT, ['--limit', '5'], {}),
    dispatch: () => call(execWithText, BIN, 'dispatch', TEXT, ['--json'], {}),
  };
  const logged = async (fn) => {
    const lines = []; const real = {};
    for (const k of ['log', 'error', 'warn']) { real[k] = console[k]; console[k] = (...a) => lines.push(a.join(' ')); }
    let result;
    try { result = await fn(); } catch (e) { result = e.message; } finally { Object.assign(console, real); }
    return { log: lines.join('\n'), result };
  };

  await run('every ask, and every other command that takes text', async () => {
    process.env.FAKE_MODE = 'answer';
    for (const [name, ask] of Object.entries(asks)) {
      fs.rmSync(SEEN, { force: true });
      const { log } = await logged(ask);
      const rows = seen();
      assert.strictEqual(rows.length, 1, `${name}: started ${rows.length}\n${log}`);
      assert.ok(rows[0].stdin.includes(WORD), `${name}: the text did not arrive`);
      assert.ok(!rows[0].argv.includes(WORD) && !rows[0].environ.includes(WORD), `${name}: ${rows[0].argv}`);
      assert.ok(!log.includes(WORD), `${name} logged: ${log}`);
    }
    fs.rmSync(SEEN, { force: true });
    await call((cb) => execAsk(BIN, TEXT, ['--no-tools'], {}, cb, { recallQuery: WORD }));
    assert.deepStrictEqual(JSON.parse(seen()[0].stdin), { text: TEXT, recall_query: WORD });
    assert.ok(seen()[0].argv.includes('ask\0--stdin-json\0--no-tools'));
  });

  for (const mode of ['old', 'deaf']) {
    await run(`every ask of a kannaka that ${mode === 'old' ? 'is too old' : 'fails'}: no second try with the text shown, and it is not logged`, async () => {
      process.env.FAKE_MODE = mode;
      for (const [name, ask] of Object.entries(asks)) {
        fs.rmSync(SEEN, { force: true });
        _reset();
        const { log, result } = await logged(ask);
        for (const r of seen()) assert.ok(!r.argv.includes(WORD), `${name}: ${r.argv}`);
        assert.ok(!log.includes(WORD) && !String(result).includes(WORD) && !String((result && result.err) || '').includes(WORD), `${name}: ${log} ${result}`);
        if (mode === 'old') assert.strictEqual(log.split('too old to take text').length, 2, `${name}: ${log}`);
      }
    });
  }
  delete process.env.FAKE_MODE;

  await run('no source gives a command its text as an argument', () => {
    const files = ['memory-bridge.js', ...['server', 'server/lib', 'scripts', 'scripts/lib'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.js')).map((f) => `${d}/${f}`))];
    const bad = files.filter((f) => /\[\s*["'](remember|recall|ask|research)["']\s*,(?!\s*["']--)|["']--(topic|recall-query|arg)["']\s*,|--quiet-tools["']\s*,\s*\w/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
    assert.deepStrictEqual(bad, []);
  });

  if (process.env.KANNAKA_TEST_BIN) await run('the real binary stores what came, and says nothing of it', () => {
    const env = { KANNAKA_BIN: process.env.KANNAKA_TEST_BIN, KANNAKA_DATA_DIR: path.join(dir, 'store'), KANNAKA_ENCODER: 'hash', KANNAKA_NATS_URL: 'nats://127.0.0.1:1' };
    const r = said({ text: TEXT, surface: 'x', private: true }, env);
    if (process.env.KANNAKA_TEST_BIN_OLD === '1') return assert.strictEqual(r.code, 3, r.out);
    assert.ok(r.code === 0 && !r.out.includes(WORD), r.out);
    const q = spawnSync(env.KANNAKA_BIN, ['recall', '--stdin'], { input: TEXT, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, ...env } });
    assert.ok(q.stdout.includes(TEXT), q.stderr);
  });
}

main().then(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (failed) { console.error(`\n${failed} text-off-argv test(s) failed`); process.exit(1); }
});
