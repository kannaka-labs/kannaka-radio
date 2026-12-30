'use strict';
// For a test's stand-in execFile: `kannaka remember|recall` takes its text on
// standard input (server/lib/kannaka-stdin.js). This hands the stand-in the
// same call once the text has come, as [verb, text, ...flags], so a test can
// look at what was stored. That the text is NOT an argument of the real
// process is text-off-argv.test.js's to prove.
module.exports = (fake) => (bin, args, opts, cb) => {
  if (args[1] !== '--stdin') return fake(bin, args, opts, cb);
  const child = { stdin: { on() {}, end(text) { Object.assign(child, fake(bin, [args[0], text, ...args.slice(2)], opts, cb)); } } };
  return child;
};
