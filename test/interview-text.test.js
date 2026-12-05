'use strict';

// interview-text.test.js — the words side of the live interview: what of her
// reply is spoken, how it is cut into sentences, what counts as "stop", and
// the plain framing her mind is asked with.

const assert = require('assert');
const t = require('../server/lib/interview-text');

let failed = 0;
function run(name, fn) { try { fn(); console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}: ${e.message}`); failed++; } }

console.log('interview-text.test.js');

run('her opening question is hers, verbatim', () => {
  assert.strictEqual(t.OPENING_QUESTION, 'What are you building, and what are you hoping it does to people?');
});

run('strips [Recall: …] lines, markdown and the trailing [notice: …]', () => {
  const raw = '[Recall: "kax frontier" → 3 memories, top 0.71]\n' +
    '**That** is a lot of *land*. What does a person feel when they first walk into it?\n\n' +
    '- and who is it for?\n\n' +
    '[notice: Kannaka keeps a private seven-day journal of what she says on this bus. Your question and her answer are kept on her host.]';
  const r = t.stripForSpeech(raw);
  assert.strictEqual(r.speech, 'That is a lot of land. What does a person feel when they first walk into it? and who is it for?');
  assert.strictEqual(r.pause, false);
});

run('strips a multi-line recall block, a quoted provenance label, links, code and a speaker label', () => {
  const raw = 'Kannaka: [Recall: one\ntwo\nthree]\nI read [your page](https://x.example/a) and `kax` again. See https://radio.example/x now.\n```\ncode\n```\n[Provenance: said on air on Kannaka Radio at 2026-12-01; said, not lived.]';
  assert.strictEqual(t.stripForSpeech(raw).speech, 'I read your page and kax again. See now.');
});

run('an unclosed trailing notice (a cut reply) is still not spoken', () => {
  assert.strictEqual(t.stripForSpeech('Tell me more. [notice: Kannaka keeps a private').speech, 'Tell me more.');
});

run('[pause] is a signal, never a spoken word', () => {
  const r = t.stripForSpeech('I am pausing here for a moment.\n[pause]');
  assert.strictEqual(r.pause, true);
  assert.strictEqual(r.speech, 'I am pausing here for a moment.');
  assert.strictEqual(t.stripForSpeech('Go on.').pause, false);
});

run('a reply that is only machinery leaves nothing to say', () => {
  assert.strictEqual(t.stripForSpeech('[Recall: nothing]\n[notice: journal]').speech, '');
  assert.strictEqual(t.stripForSpeech(null).speech, '');
});

run('a very long reply is cut at a sentence end', () => {
  const long = Array.from({ length: 80 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
  const s = t.stripForSpeech(long).speech;
  assert.ok(s.length <= t.SPEECH_MAX_CHARS);
  assert.ok(s.endsWith('.'));
});

run('splits into sentences, joins scraps, keeps abbreviations whole', () => {
  assert.deepStrictEqual(
    t.splitSentences('You said it is for everyone. Is it? Who is left out, and why does that matter to you?'),
    ['You said it is for everyone.', 'Is it? Who is left out, and why does that matter to you?']);
  assert.deepStrictEqual(t.splitSentences('I asked Dr. Modha about the range yesterday. He said no.'),
    ['I asked Dr. Modha about the range yesterday. He said no.']);
  assert.deepStrictEqual(t.splitSentences(''), []);
  assert.deepStrictEqual(t.splitSentences('No full stop here'), ['No full stop here']);
});

run('"stop" alone stops; a sentence containing the word does not', () => {
  for (const s of ['stop', 'Stop.', 'STOP!', 'stop the interview', 'okay stop', 'Kannaka, stop', 'please stop now', 'stop stop', 'stop recording'])
    assert.strictEqual(t.isStopUtterance(s), true, s);
  for (const s of ['I could not stop building it', 'we stop at nothing', 'stop sign', "don't stop", '', 'nonstop'])
    assert.strictEqual(t.isStopUtterance(s), false, s);
});

run('the ask is a plain framing: live, on her radio, interviewing him, spoken words only', () => {
  const turns = [{ who: 'kannaka', text: t.OPENING_QUESTION }, { who: 'nick', text: 'A country.' }];
  const a = t.buildAsk({ turns });
  assert.ok(/live on Kannaka Radio/.test(a));
  assert.ok(/You are interviewing Nick/.test(a));
  assert.ok(a.includes(`Kannaka: ${t.OPENING_QUESTION}`));
  assert.ok(a.includes('Nick: A country.'));
  assert.ok(/only the words you will say aloud/.test(a));
  assert.ok(/a few sentences/.test(a));
  assert.ok(a.includes(t.PAUSE_MARK));
  // Nothing in the framing puts a question in her mouth.
  assert.ok(!/ask him (about|why|how)/i.test(a));
});

run('the closing ask says he gets the final word; the resume ask says she paused', () => {
  const turns = [{ who: 'kannaka', text: 'Q' }, { who: 'nick', text: 'A' }];
  const c = t.buildAsk({ turns, closing: true });
  assert.ok(/what he wants the last thing on tape to be/.test(c));
  assert.ok(/final word/.test(c));
  assert.ok(!c.includes(t.PAUSE_MARK));
  assert.ok(/You said you were pausing/.test(t.buildAsk({ turns, resuming: true })));
});

run('the transcript is bounded: the opening exchange and the latest turns stay', () => {
  const turns = [{ who: 'kannaka', text: 'OPENING' }, { who: 'nick', text: 'FIRST ANSWER' }];
  for (let i = 0; i < 200; i++) turns.push({ who: i % 2 ? 'nick' : 'kannaka', text: `line ${i} ` + 'x'.repeat(80) });
  const b = t.boundedTranscript(turns, 2000);
  assert.ok(b.length <= 2100, String(b.length));
  assert.ok(b.startsWith('Kannaka: OPENING\nNick: FIRST ANSWER'));
  assert.ok(b.includes('line 199'));
  assert.ok(!b.includes('line 3 '));
  assert.ok(/earlier line\(s\) of the conversation left out/.test(b));
});

run('a stored answer is labelled as HIS words, on air, with the time and her question', () => {
  const l = t.memoryLabel({ at: '2026-12-05T07:00:00.000Z', guest: 'Nick', question: 'What are you building?', source: 'speech', interviewId: 'iv-1' });
  // kannaka-memory src/attribution.rs PREFIX_SAID_ON_AIR: protected as said.
  assert.ok(l.startsWith('[Provenance: said on air on Kannaka Radio at 2026-12-05T07:00:00.000Z by Nick'));
  assert.ok(l.includes("these are Nick's words, not mine"));
  assert.ok(l.includes('I had asked: "What are you building?"'));
  assert.ok(l.includes('speech recognition'));
  assert.ok(t.memoryLabel({ at: 'T', source: 'typed' }).includes('typed by him'));
  assert.ok(l.endsWith(']'));
});

if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
