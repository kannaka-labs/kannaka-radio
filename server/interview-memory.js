/**
 * interview-memory.js — what the guest said in a live interview, in Kannaka's
 * store.
 *
 * Kannaka asked for it ("stored in my memory as said-memory, attributed and
 * time-stamped") and Nick agreed (2026-12-05: "yes, she can store all of
 * it"). The yes is still asked for per interview on the host page, and a
 * journal without `storeMemory: true` stores nothing.
 *
 * How:
 *   - AFTER the interview has ended, never during: turns stay fast and no
 *     store rewrite competes with the live mix for the CPU;
 *   - one memory per answer of his, her question as context, the time he
 *     said it, labelled as HIS words on air (lib/interview-text memoryLabel);
 *     the label starts like the station's own on-air label so her store
 *     protects it as a said memory;
 *   - through voice-writeback.rememberPublication, the station's one way of
 *     writing to her store: one `kannaka remember` at a time, at low
 *     priority, each taking her store's one-shot write lock (kannaka-memory
 *     v0.17.1+; her running services reload after it since v0.17.4). There is
 *     no "remember" subject on the bus to hand a write to her running
 *     service, so this is the path that coordinates with it;
 *   - resumable: each stored answer is marked in the interview's journal
 *     file; a restart, a failure or a later retry stores only what is not
 *     marked. A repeat inside voice-writeback's dedupe window is recognised
 *     by its key (interview id + turn number) and marked, not stored twice;
 *   - loud: every failure is an ERROR line naming the interview and the
 *     answer, the journal keeps the reason, and status() reports it to the
 *     host page. It never throws.
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { memoryLabel } = require("./lib/interview-text");

// Higher than a publication of hers (0.5): she asked for these. A placeholder.
const ANSWER_IMPORTANCE = 0.7;
const SURFACE = "Kannaka Radio (live interview)";

function readJournal(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function writeJournal(file, j) {
  const tmp = `${file}.${process.pid}.mem.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(j, null, 1));
  fs.renameSync(tmp, file);
}

/** His answers in a journal, each with the question of hers before it. */
function answersOf(journal) {
  const out = [];
  let question = null;
  (journal.turns || []).forEach((t, index) => {
    if (!t || !t.text) return;
    if (t.who === "kannaka") { question = t.text; return; }
    if (t.who === "nick") out.push({ index, text: t.text, at: t.at, source: t.source, question, final: !!t.final });
  });
  return out;
}

function pendingOf(journal) {
  const stored = (journal.memory && journal.memory.stored) || {};
  return answersOf(journal).filter((a) => !stored[a.index]);
}

const _running = new Map(); // journal file → promise

/**
 * Store every not-yet-stored answer of one interview. Resolves with
 * { status: "stored" | "partial" | "failed" | "skipped", stored, failed, reason? }.
 *
 * @param {string} file  the interview's journal
 * @param {object} [o]   { wb: voice-writeback module, log, error }
 */
function storeInterview(file, o = {}) {
  const key = path.resolve(file);
  if (_running.has(key)) return _running.get(key);
  const p = _store(key, o).finally(() => _running.delete(key));
  _running.set(key, p);
  return p;
}

async function _store(file, o) {
  const wb = o.wb || require("./voice-writeback");
  const log = o.log || ((m) => console.log(`   [interview-memory] ${m}`));
  const error = o.error || ((m) => console.error(`   [interview-memory] ERROR ${m}`));
  let j;
  try { j = readJournal(file); }
  catch (e) { error(`cannot read ${file}: ${e.message}`); return { status: "failed", stored: 0, failed: 0, reason: e.message }; }
  const id = j.id || path.basename(file, ".json");
  if (j.storeMemory !== true) {
    log(`${id}: nothing stored — he did not say yes to storing for this interview`);
    return { status: "skipped", stored: 0, failed: 0, reason: "no consent recorded" };
  }
  if (!j.endedAt) {
    log(`${id}: not stored yet — the interview has not ended`);
    return { status: "skipped", stored: 0, failed: 0, reason: "not ended" };
  }
  const off = typeof wb.disabledReason === "function" ? wb.disabledReason() : null;
  if (off) {
    error(`${id}: NOTHING STORED — write-back is off: ${off}`);
    j.memory = { ...(j.memory || {}), status: "failed", lastError: off, lastTryAt: new Date().toISOString() };
    try { writeJournal(file, j); } catch (_) {}
    return { status: "failed", stored: 0, failed: pendingOf(j).length, reason: off };
  }
  const todo = pendingOf(j);
  j.memory = { stored: {}, failures: {}, ...(j.memory || {}) };
  let stored = 0, failed = 0;
  log(`${id}: storing ${todo.length} answer(s) of ${j.guest || "the guest"} in her memory`);
  for (const a of todo) {
    let r;
    try {
      r = await wb.rememberPublication({
        text: a.text,
        key: `live interview ${id} answer ${a.index}: ${a.text}`,
        results: [{ name: SURFACE, ok: true }],
        composer: `${j.guest || "the guest"}, speaking for himself`,
        label: memoryLabel({ at: a.at, guest: j.guest, question: a.question, source: a.source, interviewId: id }),
        importance: ANSWER_IMPORTANCE,
        ledger: false, // his words: not a model-composed publication
        // A CLI remember publishes its full text on the swarm bus by default,
        // and anyone can read that bus. His words were on the radio, but a
        // speech-recognition transcript of them is not ours to publish there:
        // the remember event carries ids only.
        private: true,
      });
    } catch (e) { r = { stored: false, reason: e && e.message }; }
    if (r && (r.stored || r.alreadyStored)) {
      stored++;
      j.memory.stored[a.index] = { at: new Date().toISOString(), already: r.alreadyStored ? true : undefined };
      delete j.memory.failures[a.index];
    } else {
      failed++;
      const reason = (r && r.reason) || "unknown";
      j.memory.failures[a.index] = { at: new Date().toISOString(), reason };
      error(`${id}: answer ${a.index} NOT STORED (${reason}): ${JSON.stringify(a.text.slice(0, 60))}`);
    }
    // Marked after every answer, so a crash here resumes at the next one.
    j.memory.lastTryAt = new Date().toISOString();
    try { writeJournal(file, j); } catch (e) { error(`${id}: cannot update the journal: ${e.message}`); }
  }
  const left = pendingOf(j).length;
  j.memory.status = left === 0 ? "stored" : stored ? "partial" : "failed";
  try { writeJournal(file, j); } catch (_) {}
  if (left) error(`${id}: ${left} ANSWER(S) ARE NOT IN HER MEMORY. Retry: POST /api/interview/memory {"action":"retry"} or restart the radio; the journal is ${file}`);
  else log(`${id}: all ${answersOf(j).length} answer(s) are stored (${stored} now)`);
  return { status: j.memory.status, stored, failed };
}

/**
 * Take back the yes before anything is stored (the host page's "do not store
 * this one"). Answers already stored stay; that is said in the result.
 */
function withdraw(file) {
  const j = readJournal(file);
  const already = Object.keys((j.memory && j.memory.stored) || {}).length;
  j.storeMemory = false;
  j.storeMemoryWithdrawnAt = new Date().toISOString();
  writeJournal(file, j);
  return { ok: true, alreadyStored: already };
}

/** What the host page shows. */
function status(file) {
  let j;
  try { j = readJournal(file); } catch (e) { return { known: false }; }
  const all = answersOf(j);
  const m = j.memory || {};
  return {
    known: true, id: j.id, consent: j.storeMemory === true, ended: !!j.endedAt,
    answers: all.length, stored: Object.keys(m.stored || {}).length,
    pending: pendingOf(j).length, status: m.status || (j.storeMemory === true ? "waiting" : "off"),
    failures: Object.values(m.failures || {}).map((f) => f.reason), lastError: m.lastError || null,
    running: _running.has(path.resolve(file)),
  };
}

/** Journals with a yes, an end, and answers still not stored. */
function findPending(dir) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /^iv-.*\.json$/.test(n)); } catch (_) { return []; }
  const out = [];
  for (const n of names) {
    const f = path.join(dir, n);
    try {
      const j = readJournal(f);
      if (j.storeMemory === true && j.endedAt && pendingOf(j).length) out.push(f);
    } catch (_) { /* a torn journal is reported by storeInterview when retried by hand */ }
  }
  return out.sort();
}

/** After a restart: go on where the last process stopped. One at a time. */
async function resumePending(dir, o = {}) {
  const files = findPending(dir);
  const results = [];
  for (const f of files) results.push({ file: f, ...(await storeInterview(f, o)) });
  return results;
}

module.exports = {
  storeInterview, resumePending, findPending, withdraw, status, answersOf, pendingOf,
  ANSWER_IMPORTANCE, SURFACE,
};
