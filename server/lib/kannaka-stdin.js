"use strict";
/**
 * kannaka-stdin.js: run a kannaka command with its text on standard input:
 * remember, recall, ask, research, dispatch, inbox send.
 *
 * A command line is readable by every account on the host for as long as the
 * program runs, and `kannaka` loads the whole store first, so words given as an
 * argument stay readable for seconds. They go in through the pipe instead.
 *
 * A kannaka without `--stdin` refuses the flag (exit 2; nothing stored, searched
 * or asked). `research` and `dispatch` get it before the command's name: behind
 * it, an older kannaka would take the flag itself for the text. The refusal is
 * said once in the log and handed to the caller as an error with `tooOld`. There
 * is no second try with the words on the command line.
 */
const childProcess = require("child_process");

const TOO_OLD = "the installed kannaka is too old to take text on standard input (no --stdin), and the text is not put on its command line instead";

/** Commands of which an older kannaka would take a flag behind the name for the text. */
const FLAG_FIRST = new Set(["dispatch", "research"]);
/** `inbox send <to> <verb>` comes before its flags. */
const sub = (verb, flags) => (verb === "inbox" ? flags.slice(0, 3) : []);

let _said = false;
function sayTooOld() {
  if (_said) return;
  _said = true;
  console.error(`[kannaka] NOTHING IS STORED, RECALLED OR ASKED FROM HERE: ${TOO_OLD}. Update kannaka.`);
}

/**
 * execFile for a kannaka command that takes text.
 * @param {string} bin
 * @param {string} verb        remember, recall, ask, research, dispatch or inbox
 * @param {string} text        what to store, search for or ask
 * @param {string[]} flags     the command's other arguments
 * @param {object} opts        execFile's options
 * @param {function} cb        (err, stdout, stderr), as execFile's
 * @param {function} [execFile] a test's stand-in
 * @returns the child
 */
function execWithText(bin, verb, text, flags, opts, cb, execFile = childProcess.execFile) {
  const args = FLAG_FIRST.has(verb) ? ["--stdin", verb, ...flags] : [verb, ...sub(verb, flags), "--stdin", ...flags.slice(sub(verb, flags).length)];
  const child = execFile(bin, args, opts, (err, stdout, stderr) => {
    if (err && err.code === 2 && /unknown flag: --stdin|unexpected argument '--stdin/.test(String(stderr || ""))) {
      sayTooOld();
      return cb(Object.assign(new Error(TOO_OLD), { code: 2, tooOld: true }), stdout, stderr);
    }
    cb(err, stdout, stderr);
  });
  if (child && child.stdin) {
    // A program that stops before it has read everything closes the pipe: its
    // exit code says why.
    child.stdin.on("error", () => {});
    child.stdin.end(String(text));
  }
  return child;
}

/**
 * execFile for `kannaka ask`. `recallQuery` searches her memory with other words
 * than the prompt; both go in together, as JSON.
 */
function execAsk(bin, prompt, flags, opts, cb, { recallQuery = null, execFile } = {}) {
  if (recallQuery == null) return execWithText(bin, "ask", prompt, flags, opts, cb, execFile);
  const run = execFile || childProcess.execFile;
  return execWithText(bin, "ask", JSON.stringify({ text: String(prompt), recall_query: String(recallQuery) }), flags, opts, cb,
    (b, [verb, , ...rest], o, done) => run(b, [verb, "--stdin-json", ...rest], o, done));
}

/** How a kannaka command failed, for a log. execFile's own message repeats the command line and all it printed. */
function howItFailed(err) {
  if (err.tooOld) return "this kannaka is too old, as said above";
  if (err.killed) return "timed out";
  return typeof err.code === "number" ? `exit ${err.code}` : err.code || err.signal || "no exit code";
}

module.exports = { execWithText, execAsk, howItFailed, TOO_OLD, _reset: () => { _said = false; } };
