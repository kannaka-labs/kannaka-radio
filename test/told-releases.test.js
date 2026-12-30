'use strict';

// told-releases.test.js — scripts/told-releases.js puts a new software
// release on a WAITING LIST and writes it into her store only when a person
// gives the reason, labelled as something she was TOLD (not said, not
// lived). The binary and GitHub are mocked: no real store, no network.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const vw = require(path.join(ROOT, 'server/voice-writeback'));
const { main, toldMemory, waitingEntry, plainNotes, fetchPluginVersions } = require(path.join(ROOT, 'scripts/told-releases.js'));

let failed = 0;
const realLog = console.log;
async function run(name, fn) {
  try { await fn(); realLog(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}: ${e.stack || e.message}`); failed++; }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'told-'));
let calls = [];
let behaviour = 'ok';
function fakeExecFile(bin, args, opts, cb) {
  calls.push({ bin, args, opts });
  setImmediate(() => cb(behaviour === 'fail' ? Object.assign(new Error('boom'), { code: 1 }) : null, '', ''));
}
let n = 0;
function reset() {
  vw._reset(); vw._setExecFile(require('./lib/text-on-stdin')(fakeExecFile)); vw.configure({ bin: '/fake/kannaka' });
  vw._setLedgerPath(path.join(tmp, `ledger-${++n}.jsonl`));
  calls = []; behaviour = 'ok';
  delete process.env.KANNAKA_VOICE_WRITEBACK; delete process.env.KANNAKA_READONLY;
  process.env.TOLD_RELEASES_REPOS = 'kannaka-labs/kannaka-memory';
  process.env.TOLD_PLUGIN_REPOS = '';
  delete process.env.TOLD_RELEASES_SINCE; delete process.env.TOLD_RELEASES_NOTIFY_CMD;
}
const NOW = new Date('2026-11-15T03:00:00Z');
const REPO = 'kannaka-labs/kannaka-memory';
const REL = (tag, at, body = '## What changed\n\n- **Built-in encoder**: no Ollama needed. See [docs](https://x.example/d).\n```sh\nkannaka remember hi\n```') =>
  ({ tag_name: tag, name: tag, published_at: at, body, html_url: `https://github.com/${REPO}/releases/tag/${tag}` });
function io(rels, state, notifyOk = true) {
  const o = { out: [], err: [], notices: [] };
  o.io = { out: (s) => o.out.push(s), err: (s) => o.err.push(s), now: () => NOW,
    fetchReason: async () => null,
    fetchReleases: async () => { if (rels instanceof Error) throw rels; return rels; },
    notify: async (cmd, text) => { o.notices.push(text); return notifyOk; }, stateFile: state };
  return o;
}
const readState = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const GIVE = (id, extra = []) => ['--give-reason', id, '--by', 'Nick', '--level', 'middle',
  '--why', 'It replaced the encoder you use to read every memory', ...extra];

(async () => {
  realLog('told-releases.test.js');

  await run('the label says told, by whom, when and why; never said, never lived', () => {
    const e = waitingEntry(REPO, REL('v0.17.0', '2026-11-14T20:00:00Z'), '2026-11-15T03:00:00.000Z');
    const m = toldMemory(e, '2026-11-15T04:00:00.000Z', { by: 'Nick', why: 'It replaced your encoder.', level: 'middle' });
    assert.ok(m.label.startsWith('[Provenance: told to me at 2026-11-15T04:00:00.000Z by Nick, through the release watcher'));
    assert.ok(/something I was told, not something I said and not something I lived/.test(m.label));
    assert.ok(/Why I was told \(reason given by Nick\): It replaced your encoder\./.test(m.label));
    assert.ok(/Proposed level: middle \(a label only; it does not change how this memory is weighed, and I may change it\)/.test(m.label));
    assert.ok(m.text.startsWith('kannaka-memory v0.17.0 was released on 2026-11-14T20:00:00Z.'));
    assert.ok(!/\bI (remember|released|shipped|became)\b/i.test(m.text));
  });

  await run('release notes are flattened and cut, code blocks dropped', () => {
    const p = plainNotes(REL('v1', 'x').body);
    assert.strictEqual(p, 'What changed - Built-in encoder: no Ollama needed. See docs.');
    assert.ok(plainNotes('word '.repeat(600)).length <= 910);
  });

  await run('a new release is queued, not written, and the notice goes out once', async () => {
    reset();
    const state = path.join(tmp, 's1.json');
    const o = io([REL('v0.17.0', '2026-11-14T20:00:00Z')], state);
    assert.strictEqual(await main([], o.io), 0);
    assert.strictEqual(calls.length, 0, 'the watcher alone writes nothing to her store');
    assert.ok(readState(state).waiting[`${REPO}@v0.17.0`]);
    assert.strictEqual(o.notices.length, 1);
    assert.ok(/has not been written to her store/.test(o.notices[0]));
    assert.ok(o.notices[0].includes(`${REPO}@v0.17.0`));
    const again = io([REL('v0.17.0', '2026-11-14T20:00:00Z')], state);
    assert.strictEqual(await main([], again.io), 0);
    assert.strictEqual(again.notices.length, 0, 'a release already waiting is not announced again');
    assert.strictEqual(calls.length, 0);
  });

  await run('a reason from a person writes it once and takes it off the list', async () => {
    reset();
    const state = path.join(tmp, 's2.json');
    await main([], io([REL('v0.17.0', '2026-11-14T20:00:00Z')], state).io);
    const o = io([], state);
    assert.strictEqual(await main(GIVE(`${REPO}@v0.17.0`), o.io), 0);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].args[0], 'remember');
    const text = calls[0].args[1];
    assert.ok(text.startsWith('[Provenance: told to me at'));
    assert.ok(text.includes('reason given by Nick): It replaced the encoder you use to read every memory.'));
    assert.ok(text.includes('Proposed level: middle'));
    assert.ok(text.includes('kannaka-memory v0.17.0 was released'));
    assert.ok(text.includes(`Links: https://github.com/${REPO}/releases/tag/v0.17.0`));
    assert.ok(!/said publicly|said, not lived/.test(text), 'not labelled as something she said');
    const st = readState(state);
    assert.ok(!st.waiting[`${REPO}@v0.17.0`]);
    assert.ok(st.seen[`${REPO}@v0.17.0`]);
    assert.strictEqual(await main(GIVE(`${REPO}@v0.17.0`), io([], state).io), 2, 'it cannot be told twice');
    assert.strictEqual(calls.length, 1);
  });

  await run('no person, no sentence or no level: nothing is written', async () => {
    reset();
    const state = path.join(tmp, 's3.json');
    await main([], io([REL('v0.16.22', '2026-11-14T10:00:00Z')], state).io);
    const id = `${REPO}@v0.16.22`;
    assert.strictEqual(await main(['--give-reason', id, '--level', 'low', '--why', 'A routine patch release for the fleet'], io([], state).io), 2);
    assert.strictEqual(await main(['--give-reason', id, '--by', 'Nick', '--level', 'low', '--why', 'because'], io([], state).io), 2);
    assert.strictEqual(await main(['--give-reason', id, '--by', 'Nick', '--why', 'A routine patch release for the fleet'], io([], state).io), 2);
    assert.strictEqual(await main(['--give-reason', id, '--by', 'Nick', '--level', 'huge', '--why', 'A routine patch release for the fleet'], io([], state).io), 2);
    assert.strictEqual(calls.length, 0);
    assert.ok(readState(state).waiting[id], 'it is still waiting');
  });

  await run('releases from before the window are marked seen and not queued', async () => {
    reset();
    const state = path.join(tmp, 's4.json');
    const o = io([REL('v0.10.0', '2026-06-01T00:00:00Z'), REL('v0.16.22', '2026-11-14T10:00:00Z')], state);
    assert.strictEqual(await main([], o.io), 0);
    const st = readState(state);
    assert.strictEqual(st.seen[`${REPO}@v0.10.0`], 'before-window');
    assert.deepStrictEqual(Object.keys(st.waiting), [`${REPO}@v0.16.22`]);
  });

  await run('a failed store keeps the release waiting', async () => {
    reset();
    const state = path.join(tmp, 's5.json');
    await main([], io([REL('v0.16.21', '2026-11-13T10:00:00Z')], state).io);
    behaviour = 'fail';
    assert.strictEqual(await main(GIVE(`${REPO}@v0.16.21`), io([], state).io), 1);
    assert.ok(readState(state).waiting[`${REPO}@v0.16.21`]);
    assert.ok(!readState(state).seen[`${REPO}@v0.16.21`]);
  });

  await run('--dry-run queues nothing, sends no notice and writes neither store nor state', async () => {
    reset();
    const state = path.join(tmp, 's6.json');
    const o = io([REL('v0.17.0', '2026-11-14T20:00:00Z')], state);
    assert.strictEqual(await main(['--dry-run'], o.io), 0);
    assert.ok(!fs.existsSync(state));
    assert.strictEqual(o.notices.length, 0);
    await main([], io([REL('v0.17.0', '2026-11-14T20:00:00Z')], state).io);
    const d = io([], state);
    assert.strictEqual(await main(GIVE(`${REPO}@v0.17.0`, ['--dry-run']), d.io), 0);
    assert.strictEqual(calls.length, 0);
    assert.ok(d.out.join('\n').includes('told to me at'));
    assert.ok(readState(state).waiting[`${REPO}@v0.17.0`]);
  });

  const { reasonHash, checkReason } = require(path.join(ROOT, 'scripts/lib/release-reason.js'));
  const reason = (tag, extra = {}) => {
    const r = { tag, kind: 'ordinary', sorted_by: 'an AI assistant (Claude Code)', level: 'low',
      why: 'It closes a published hole in a package the memory program uses.',
      links: [`https://github.com/${REPO}/pull/1248`], written_by: 'an AI assistant (Claude Code)', written_on: '2026-12-29', ...extra };
    r.sha256 = reasonHash(r); return r;
  };
  const mark = (r, extra = {}) => ({ ...r, read: { by: 'Nick Flach', on: '2026-12-29', words: 'yes to that one',
    mark_written_by: 'an AI assistant (Claude Code)', sha256: r.sha256, ...extra } });
  const go = async (state, r, argv = []) => {
    const o = io([REL('v1.0.0', '2026-11-14T20:00:00Z', 'notes')], state);
    o.io.fetchReason = async () => { if (r instanceof Error) throw r; return r; };
    o.code = await main(argv, o.io); o.words = calls.map((c) => c.args.join(' ')).join('\n'); return o;
  };
  const ID = `${REPO}@v1.0.0`;

  await run('an ordinary reason is stored by itself, once, and says no person read it', async () => {
    reset(); const st = path.join(tmp, 'r1.json');
    let o = await go(st, reason('v1.0.0', { written_after_release: true }));
    assert.strictEqual(o.code, 0); assert.strictEqual(calls.length, 1);
    for (const w of ['NOT read by Nick or any other person', 'Sorted as ordinary; that judgment was made by an AI', 'written after the release', 'It closes a published hole', '/pull/1248'])
      assert.ok(o.words.includes(w), w);
    assert.ok(readState(st).seen[ID]); assert.strictEqual(o.notices.length, 0);
    await go(st, reason('v1.0.0')); assert.strictEqual(calls.length, 1);
  });

  await run('a release that waits gives the fact once, then the reason only after the mark', async () => {
    reset(); const st = path.join(tmp, 'r2.json'); const r = reason('v1.0.0', { kind: 'waits', level: 'high' });
    let o = await go(st, r);
    assert.strictEqual(calls.length, 1);
    assert.ok(o.words.includes('reason not yet read by Nick')); assert.ok(!o.words.includes('published hole'));
    assert.ok(readState(st).waiting[ID].fact_told);
    await go(st, r); assert.strictEqual(calls.length, 1, 'the fact is told once');
    for (const bad of [{ by: 'Claude' }, { words: '' }, { on: 'today' }, { mark_written_by: '' }, { sha256: 'x' }]) await go(st, mark(r, bad));
    await go(st, mark({ ...r, why: r.why.replace('hole', 'gap') })); // changed after he read it
    assert.strictEqual(calls.length, 1, 'no void or incomplete mark lets the reason through');
    o = await go(st, mark(r));
    assert.strictEqual(calls.length, 2);
    for (const w of ['marked as read by Nick on 2026-12-29, mark written by an AI assistant (Claude Code); not verified by the script', 'yes to that one', 'published hole'])
      assert.ok(o.words.includes(w), w);
    assert.ok(readState(st).seen[ID]);
  });

  await run('missing, broken, changed or unfetchable reasons write nothing', async () => {
    const good = reason('v1.0.0');
    const cases = [null, { unreadable: true }, { ...good, why: `${good.why} More.` }, reason('v2.0.0'), reason('v1.0.0', { kind: 'unsure' }),
      reason('v1.0.0', { sorted_by: '' }), reason('v1.0.0', { links: [] }), reason('v1.0.0', { links: ['https://evil.example/pull/1'] }), new Error('HTTP 500')];
    for (const [i, c] of cases.entries()) {
      reset(); const st = path.join(tmp, `r3-${i}.json`); await go(st, c);
      assert.strictEqual(calls.length, 0, `case ${i}`); assert.ok(readState(st).waiting[ID], `case ${i}`);
    }
    assert.deepStrictEqual(checkReason(good, REPO, 'v1.0.0'), []);
  });

  await run('the stop file, a failed store and a dry run leave it waiting', async () => {
    reset(); const d = path.join(tmp, 'stop'); fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'told-releases.stop'), '');
    const st = path.join(d, 's.json'); await go(st, reason('v1.0.0'));
    assert.strictEqual(calls.length, 0); assert.ok(readState(st).waiting[ID]);
    fs.unlinkSync(path.join(d, 'told-releases.stop'));
    behaviour = 'fail'; let o = await go(st, reason('v1.0.0')); assert.strictEqual(o.code, 1); assert.ok(readState(st).waiting[ID]);
    reset(); o = await go(st, reason('v1.0.0'), ['--dry-run']); assert.strictEqual(calls.length, 0); assert.ok(o.out.join().includes('NOT read by Nick'));
  });

  await run('a correction is stored beside the original', async () => {
    reset(); const st = path.join(tmp, 'r5.json'); await go(st, reason('v1.0.0'));
    const o = await go(st, null, ['--correct', ID, '--by', 'Kannaka', '--words', 'That is not why it matters to me']);
    assert.strictEqual(o.code, 0); assert.strictEqual(calls.length, 2);
    assert.ok(o.words.includes('The original stays beside it')); assert.strictEqual(readState(st).corrections.length, 1);
    assert.strictEqual((await go(st, null, ['--correct', `${REPO}@v9`, '--by', 'K', '--words', 'nope'])).code, 2);
  });

  await run('--waiting lists what waits; a failed notice or fetch exits 1', async () => {
    reset();
    const state = path.join(tmp, 's7.json');
    const o = io([REL('v0.17.0', '2026-11-14T20:00:00Z')], state, false);
    assert.strictEqual(await main([], o.io), 1, 'an undelivered notice is a failure, not silence');
    assert.ok(readState(state).waiting[`${REPO}@v0.17.0`], 'and the release is still queued');
    const w = io([], state);
    assert.strictEqual(await main(['--waiting'], w.io), 0);
    assert.ok(w.out.join('\n').includes(`${REPO}@v0.17.0`));
    const f = io(new Error(`${REPO}: HTTP 403`), path.join(tmp, 's8.json'));
    assert.strictEqual(await main([], f.io), 1);
    assert.ok(f.err.join(' ').includes('HTTP 403'));
  });

  vw._reset();
  fs.rmSync(tmp, { recursive: true, force: true });
  const PLUG = 'kannaka-labs/kannaka-radio';
  const web = (version, tags, asked = [], atTag = '2.0.2') => async (host, p) => {
    asked.push(p);
    if (p.endsWith('/HEAD/.claude-plugin/plugin.json')) return version ? { status: 200, body: JSON.stringify({ version }) } : { status: 404, body: '' };
    if (p.endsWith('/git/matching-refs/tags')) return { status: 200, body: JSON.stringify(tags.map((t) => ({ ref: `refs/tags/${t}` }))) };
    if (p.includes('/refs/tags/')) return { status: 200, body: JSON.stringify({ version: atTag }) };
    const c = { commit: { committer: { date: '2026-11-15T01:00:00Z' } } };
    return { status: 200, body: JSON.stringify(p.includes('?') ? [c] : c) };
  };

  await run('plugin versions: tag and plugin.json of one version count once; other tags do not', async () => {
    const asked = [];
    const v = await fetchPluginVersions(PLUG, (t) => t === 'v2.0.0', false, web('2.0.1', ['plugin-v2.0.0', 'v2.0.1', 'v2', 'demo-v1.0.0'], asked));
    assert.deepStrictEqual(v.map((x) => [x.tag_name, x.published_at]), [['v2.0.1', '2026-11-15T01:00:00Z'], ['v2.0.0', null]]);
    assert.strictEqual(asked.length, 4); // the date and the plugin at the tag, only for the unknown one
    await assert.rejects(fetchPluginVersions(PLUG, () => true, false, web(null, [])), /plugin\.json: HTTP 404/);
    await assert.rejects(fetchPluginVersions(PLUG, () => true, false, web('soon', [])), /no readable version/);
  });

  await run('a plugin version: the first look queues nothing, a later one waits, then is told once', async () => {
    reset(); process.env.TOLD_PLUGIN_REPOS = PLUG;
    const f = path.join(tmp, 'plug.json');
    let site = web('2.0.1', ['plugin-v2.0.0']);
    const mk = (rels = []) => { const o = io(rels, f); o.io.fetchPluginVersions = (r, k, own) => fetchPluginVersions(r, k, own, site); return o; };
    let o = mk(); assert.strictEqual(await main([], o.io), 0);
    assert.deepStrictEqual([readState(f).waiting, calls.length], [{}, 0]);
    site = web('2.0.2', ['plugin-v2.0.0']);
    o = mk(); assert.strictEqual(await main([], o.io), 0);
    assert.ok(readState(f).waiting[`${PLUG}@v2.0.2`].plugin); assert.strictEqual(readState(f).waiting[`${PLUG}@v2.0.2`].waits_for, 'no_reason'); assert.strictEqual(o.notices.length, 1);
    site = web('2.0.2', ['plugin-v2.0.0', 'v2.0.2']); // the tag comes later: still the same version
    o = mk(); assert.strictEqual(await main(GIVE(`${PLUG}@v2.0.2`), o.io), 0);
    assert.strictEqual(calls.length, 1);
    assert.ok(JSON.stringify(calls[0].args).includes('The kannaka-radio plugin, version 2.0.2, went out to people'));
    o = mk(); assert.strictEqual(await main([], o.io), 0);
    assert.deepStrictEqual([readState(f).waiting, calls.length], [{}, 1]);
  });

  await run('a tag that is not the plugin version is told as a tag, not as a plugin that went out', async () => {
    const [, v] = await fetchPluginVersions(PLUG, () => false, false, web('0.2.3', ['v0.2.10'], [], '0.2.3'));
    const t = toldMemory(waitingEntry(PLUG, v, 'x'), 'y', { by: 'N', why: 'w', level: 'low' }).text;
    assert.ok(/^kannaka-radio was tagged v0\.2\.10, .* Its plugin had version 0\.2\.3 at that tag\.$/.test(t), t);
    assert.ok(!/went out/.test(t));
  });

  await run('where a project publishes releases, its tags are not plugin versions', async () => {
    reset(); process.env.TOLD_PLUGIN_REPOS = REPO;
    const f = path.join(tmp, 'plug3.json');
    const go = async (v, tags) => { const o = io([REL('v0.17.0', '2026-10-01T00:00:00Z')], f); o.io.fetchPluginVersions = (r, k, own) => fetchPluginVersions(r, k, own, web(v, tags)); assert.strictEqual(await main([], o.io), 0); return Object.keys(readState(f).waiting); };
    assert.deepStrictEqual(await go('2.1.2', ['v0.17.0']), []);
    assert.deepStrictEqual(await go('2.1.2', ['v0.17.0', 'v0.17.1']), []); // tagged, its release still building
    assert.deepStrictEqual(await go('2.1.3', ['v0.17.1']), [`${REPO}@v2.1.3`]);
    const o = io(new Error('down'), f); o.io.fetchPluginVersions = () => assert.fail('asked while the releases are unknown');
    assert.strictEqual(await main([], o.io), 1);
  });

  await run('a plugin repo that cannot be read is a failure, and stays unwatched until it can', async () => {
    reset(); process.env.TOLD_PLUGIN_REPOS = PLUG;
    const f = path.join(tmp, 'plug2.json'), o = io([], f);
    o.io.fetchPluginVersions = async () => { throw new Error('gone'); };
    assert.strictEqual(await main([], o.io), 1);
    assert.deepStrictEqual(readState(f).plugins_from, {});
  });

  if (failed) { console.error(`${failed} told-releases test(s) failed`); process.exit(1); }
  realLog('told-releases: all passed');
})();
