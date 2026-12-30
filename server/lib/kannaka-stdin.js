"use strict";
/**
 * kannaka-stdin.js: run `kannaka remember|recall` with the text on standard input.
 *
 * A command line is readable by every account on the host for as long as the
 * program runs, and `kannaka` loads the whole store first, so words given as an
 * argument stay readable for seconds. They go in through the pipe instead.
 *
 * A kannaka without `--stdin` refuses the flag (exit 2, nothing stored, nothing
 * searched). That is said once in the log and handed to the caller as an error
 * with `tooOld`. There is no second try with the words on the command line.
 */
const childProcess = require("child_process");

const TOO_OLD = "the installed kannaka is too old to take text on standard input (no --stdin), and the text is not put on its command line instead";

let _said = false;
function sayTooOld() {
  if (_said) return;
  _said = true;
  console.error(`[kannaka] NOTHING IS STORED OR RECALLED FROM HERE: ${TOO_OLD}. Update kannaka.`);
}

/**
 * execFile for a kannaka command that takes text.
 * @param {string} bin
 * @param {"remember"|"recall"} verb
 * @param {string} text        what to store or search for
 * @param {string[]} flags     the command's other arguments
 * @param {object} opts        execFile's options
 * @param {function} cb        (err, stdout, stderr), as execFile's
 * @param {function} [execFile] a test's stand-in
 * @returns the child
 */
function execWithText(bin, verb, text, flags, opts, cb, execFile = childProcess.execFile) {
  const child = execFile(bin, [verb, "--stdin", ...flags], opts, (err, stdout, stderr) => {
    if (err && err.code === 2 && /unknown flag: --stdin/.test(String(stderr || ""))) {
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

module.exports = { execWithText, TOO_OLD, _reset: () => { _said = false; } };
