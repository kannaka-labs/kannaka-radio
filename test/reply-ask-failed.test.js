'use strict';

// reply-ask-failed.test.js
//
// The three reply loops printed "SKIP (kannaka declined)" whenever `kannaka ask`
// gave no draft: a timeout, a missing binary, an API error and an exit 1 all
// read as her choosing not to answer. A decline is only an ask that exited 0
// with her decline as its text. Everything else is a failed ask, logged with
// how it ended and the end of its stderr, and counted on its own.
//
// The ask here is a stand-in: KANNAKA_BIN is this node binary, and a preload
// (NODE_OPTIONS=--require) prints and exits as FAKE_ASK says before node ever
// looks for a script called "ask". No kannaka binary and no store is touched.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-ask-failed-'));
const fake = path.join(dir, 'fake-ask.js');
fs.writeFileSync(fake, [
  'const m = process.env.FAKE_ASK || "";',
  'if (m === "exit1") { process.stderr.write("agent error: nothing said: the answer held only recall or working\\n"); process.exit(1); }',
  'if (m === "empty") process.exit(0);',
  'if (m === "decline") { process.stdout.write("SKIP\\n"); process.exit(0); }',
  'if (m === "reply") { process.stdout.write("The interference pattern is the memory; nothing else has to store it.\\n"); process.exit(0); }',
].join('\n'));

process.env.KANNAKA_BIN = process.execPath;
process.env.NODE_OPTIONS = `--require ${JSON.stringify(fake)}`;

const lib = require(path.join(ROOT, 'scripts/lib/kannaka-reply'));
const bluesky = require(path.join(ROOT, 'scripts/bluesky-reply-loop'));
const { askFailure, skipWhy, tallySkip, tallyLine } = lib;

let failed = 0;
const pending = [];
function run(name, fn) {
  pending.push(Promise.resolve().then(fn).then(
    () => console.log(`  ok  ${name}`),
    (e) => { failed += 1; console.error(`  FAIL ${name}: ${e.message}`); },
  ));
}

console.log('reply-ask-failed.test.js');

run('askFailure says how the ask ended and keeps the end of stderr on one line', () => {
  assert.strictEqual(askFailure({ code: 1 }, 'agent error: nothing said\n'), 'exit 1: agent error: nothing said');
  assert.strictEqual(askFailure({ code: 2 }, ''), 'exit 2');
  assert.strictEqual(askFailure({ killed: true, code: null }, ''), 'timed out');
  assert.strictEqual(askFailure({ code: 'ENOENT', message: 'spawn kannaka ENOENT' }, ''), 'could not run (ENOENT)');
  const long = askFailure({ code: 1 }, `${'x'.repeat(900)}\nthe last line`);
  assert.ok(long.endsWith('the last line') && long.length < 320 && !/\n/.test(long), long);
});

run('skipWhy calls it a decline only when she declined', () => {
  assert.strictEqual(skipWhy({ declined: true }), 'kannaka declined');
  assert.strictEqual(skipWhy({ failed: 'exit 1: boom' }), 'ask failed (exit 1: boom)');
  assert.strictEqual(skipWhy({ reason: 'public-text check: empty' }), 'public-text check: empty');
  assert.strictEqual(skipWhy({}), 'no draft');
  // A failure is never reported as a decline, whatever else is set.
  assert.strictEqual(skipWhy({ failed: 'timed out', declined: true }), 'ask failed (timed out)');
});

run('failed asks are counted apart from declines', () => {
  const tally = {};
  tallySkip(tally, { declined: true });
  tallySkip(tally, { failed: 'exit 1' });
  tallySkip(tally, { failed: 'timed out' });
  tallySkip(tally, { reason: 'draft shorter than 20 characters' });
  assert.deepStrictEqual(tally, { declined: 1, failed: 2, refused: 1 });
  assert.strictEqual(tallyLine(tally), 'declined 1, ask failed 2, refused by a check 1');
  assert.strictEqual(tallyLine({}), 'declined 0, ask failed 0, refused by a check 0');
});

// Each draftReply (the shared one, and the Bluesky loop's own copy) against the stand-in.
const drafts = {
  'lib draftReply': (info) => lib.draftReply('a post about wave memory', 'someone', 'Mastodon', 480, info),
  'bluesky draftReply': (info) => bluesky.draftReply('a post about wave memory', 'someone.bsky.social', info),
};
let chain = Promise.resolve();
const serial = (name, fn) => { chain = chain.then(() => { run(name, fn); return pending[pending.length - 1]; }); };

for (const [which, draft] of Object.entries(drafts)) {
  serial(`${which}: exit 1 is a failed ask, with the exit code and the stderr tail`, async () => {
    process.env.FAKE_ASK = 'exit1';
    const info = {};
    assert.strictEqual(await draft(info), null);
    assert.ok(!info.declined, 'a failed ask must not be a decline');
    assert.ok(/^exit 1: .*nothing said/.test(info.failed), String(info.failed));
    assert.ok(/^ask failed \(exit 1/.test(skipWhy(info)), skipWhy(info));
  });
  serial(`${which}: exit 0 with nothing to read is a failed ask too`, async () => {
    process.env.FAKE_ASK = 'empty';
    const info = {};
    assert.strictEqual(await draft(info), null);
    assert.ok(!info.declined);
    assert.strictEqual(info.failed, 'exit 0 with no reply text');
  });
  serial(`${which}: exit 0 with her SKIP is a decline`, async () => {
    process.env.FAKE_ASK = 'decline';
    const info = {};
    assert.strictEqual(await draft(info), null);
    assert.strictEqual(info.declined, true);
    assert.ok(!info.failed);
    assert.strictEqual(skipWhy(info), 'kannaka declined');
  });
  serial(`${which}: a reply is still a reply`, async () => {
    process.env.FAKE_ASK = 'reply';
    const info = {};
    assert.strictEqual(await draft(info), 'The interference pattern is the memory; nothing else has to store it.');
    assert.ok(!info.failed && !info.declined);
  });
}

chain.then(() => Promise.all(pending)).then(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (failed) { console.error(`${failed} failed`); process.exit(1); }
  console.log('all passed');
});
