/**
 * track-change-side-effects.test.js — both track-change paths must fire the
 * same listener-visible side effects (#140).
 *
 * onTrackChange has two branches: one that runs after a DJ talk segment, and
 * the normal one. They have now drifted in BOTH directions:
 *
 *   #140 — the talk-segment branch never called icecast-metadata.updateMetadata,
 *          so every track following a DJ segment left /stream and /preview
 *          listeners looking at the PREVIOUS track's now-playing text.
 *   #124 — the mirror image: the talk-segment branch published an ear attention
 *          event and the normal branch published none.
 *
 * A comment asking future editors to keep them in sync has demonstrably not
 * been enough, so this asserts it structurally.
 *
 * Source-level by necessity: the branches live inside a DJEngine callback in
 * server/index.js, which cannot be driven without booting the whole station.
 * The assertions are deliberately about CALL SITES, not helpers — the drift
 * has always been a missing call, never a broken function.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try { fn(); console.log(`  ✅ ${name}`); passed++; }
  catch (e) { console.log(`  ❌ ${name}: ${e.message}`); failed++; }
}

const SRC = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');

/** The talk-segment branch: from executeTalkSegment( to its closing `});`. */
function talkSegmentBranch() {
  const start = SRC.indexOf('voiceDJ.executeTalkSegment(actual');
  assert.ok(start > 0, 'could not locate the talk-segment branch');
  // The normal branch begins at the "Normal track change flow" marker.
  const end = SRC.indexOf('Normal track change flow', start);
  assert.ok(end > start, 'could not locate the end of the talk-segment branch');
  return SRC.slice(start, end);
}

function normalBranch() {
  const start = SRC.indexOf('Normal track change flow');
  assert.ok(start > 0, 'could not locate the normal track-change branch');
  return SRC.slice(start, start + 4000);
}

console.log('\ntrack-change-side-effects.test.js');

/** The head of the talk-segment branch: what runs AT the change, before executeTalkSegment(. */
function talkSegmentHead() {
  const start = SRC.indexOf('voiceDJ.shouldTalk(actual)');
  const end = SRC.indexOf('voiceDJ.executeTalkSegment(actual', start);
  assert.ok(start > 0 && end > start, 'could not locate the head of the talk-segment branch');
  return SRC.slice(start, end);
}

/** publishNowPlaying's body. */
function publishNowPlayingBody() {
  const start = SRC.indexOf('function publishNowPlaying(actual)');
  assert.ok(start > 0, 'publishNowPlaying not found');
  return SRC.slice(start, SRC.indexOf('\n}', start));
}

test('#140 the now-playing side effects live in one function: state, Flux, Icecast title', () => {
  const body = publishNowPlayingBody();
  assert.ok(/broadcastState\(\)/.test(body), 'no state broadcast');
  assert.ok(/flux\.publishTrackChange\(actual\)/.test(body), 'no Flux now-playing');
  assert.ok(/updateMetadata\(actual, \{ delayMs: icyTitleDelayMs\(\) \}\)/.test(body),
    'no Icecast title, or not held until the audio leaves the encoder');
  const hits = (SRC.match(/updateMetadata\(actual\b/g) || []).length;
  assert.strictEqual(hits, 1, `the track-change Icecast title is pushed from one place, found ${hits}`);
});

test('#140 the talk-segment path publishes now-playing after the talk when not on /stream', () => {
  assert.ok(/if \(!nowPlayingAtOnce\) publishNowPlaying\(actual\)/.test(talkSegmentBranch()),
    'a track airing after a DJ segment must update now-playing, or listeners ' +
    'keep seeing the previous track');
});

test('2026-12-11 on /stream the talk-segment path names the new track AT the change', () => {
  const head = talkSegmentHead();
  assert.ok(/const nowPlayingAtOnce = streamIsOnAir\(\)/.test(head),
    'the branch must ask whether /stream is on air');
  assert.ok(/if \(nowPlayingAtOnce\) \{\s*publishNowPlaying\(actual\);/.test(head),
    'the talk is not in /stream audio: the song starting now must be named now, not ~35 s later');
  // The page freezes its text on dj_talk_pending; /stream listeners must not get it.
  const pending = head.indexOf('dj_talk_pending');
  assert.ok(pending > 0 && pending > head.indexOf('} else {'),
    'dj_talk_pending goes out only for the legacy, paused web player');
});

test('#140 the normal path publishes now-playing', () => {
  assert.ok(/publishNowPlaying\(actual\)/.test(normalBranch()),
    'the path that already worked must keep working');
});

test('#124 both paths publish an ear attention event (the mirror drift)', () => {
  // onTrackHeard wraps publishEarAttention (#289), pinned in track-memory-store.test.js.
  assert.ok(/(?:publishEarAttention|onTrackHeard)\(actual, perc\)/.test(talkSegmentBranch()),
    'talk-segment path lost its ear publish');
  assert.ok(/(?:publishEarAttention|onTrackHeard)\(actual, perc\)/.test(normalBranch()),
    'normal path lost its ear publish');
});

test('both paths announce the change to sync clients', () => {
  assert.ok(/syncManager\.trackChanged\(actual\.file\)/.test(talkSegmentBranch()));
  assert.ok(/syncManager\.trackChanged\(actual\.file\)/.test(normalBranch()));
});

test('Flux hears each track change from publishNowPlaying, once', () => {
  const hits = (SRC.match(/flux\.publishTrackChange\(actual\)/g) || []).length;
  assert.strictEqual(hits, 1, `expected the one call inside publishNowPlaying, found ${hits}`);
});

console.log(`\n${'─'.repeat(50)}`);
console.log(`  Track-change side effects: ${passed} passed, ${failed} failed`);
console.log(`${'─'.repeat(50)}`);
if (failed > 0) process.exit(1);
