/**
 * hear.js — how long the radio waits for `kannaka hear`, and what it says
 * when the wait runs out.
 *
 * `kannaka hear` loads the whole memory store, adds what it heard and saves
 * the store again. With a store of a few hundred MB and other writers taking
 * turns, that passed 30 seconds a few times a day. The radio then killed the
 * program in the middle of its save: what it heard was lost, a store-sized
 * temp file was left on disk until a later save swept it, and nothing was
 * logged, because most callers passed an empty callback (2026-12-26).
 */
"use strict";

/** Long enough for a busy store; a hear that takes this long is stuck. */
const HEAR_TIMEOUT_MS = 120000;

/** One line for the log when a hear fails; null when it did not fail. */
function hearFailure(err, what) {
  if (!err) return null;
  const why = err.killed || err.signal
    ? `stopped after ${Math.round(HEAR_TIMEOUT_MS / 1000)} s (${err.signal || "killed"}); what it heard was not saved`
    : (err.code !== undefined && err.code !== null ? `exit ${err.code}` : String(err.message || err).split("\n")[0].slice(0, 160));
  return `   [hear] ${what || "audio"}: ${why}`;
}

/** A callback for callers that only want a failure logged. */
function logHearFailure(what, log = console.warn) {
  return (err) => { const line = hearFailure(err, what); if (line) log(line); };
}

module.exports = { HEAR_TIMEOUT_MS, hearFailure, logHearFailure };
