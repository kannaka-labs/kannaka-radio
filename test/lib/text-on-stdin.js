'use strict';
// For a test's stand-in execFile: a kannaka command takes its text on
// standard input (server/lib/kannaka-stdin.js). This hands the stand-in the
// same call once the text has come, as [verb, text, ...flags], so a test can
// look at what was stored. That the text is NOT an argument of the real
// process is text-off-argv.test.js's to prove.
module.exports = (fake) => (bin, args, opts, cb) => {
  const at = args.findIndex((a) => a === '--stdin' || a === '--stdin-json');
  if (at !== 0 && at !== 1) return fake(bin, args, opts, cb);
  const [verb, ...flags] = args.filter((_, i) => i !== at);
  const child = { stdin: { on() {}, end(text) { Object.assign(child, fake(bin, [verb, text, ...flags], opts, cb)); } } };
  return child;
};
