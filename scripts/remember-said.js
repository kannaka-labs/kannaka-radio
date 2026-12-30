#!/usr/bin/env node
/**
 * remember-said.js — write something said under Kannaka's name into her own
 * store, by hand, with the same provenance label and the same shared dedupe
 * ledger as everything the radio posts (server/voice-writeback.js).
 *
 * For words that went out by a path no code here runs: a correction posted
 * from a Claude Code session, a reply typed into a client, a post from
 * another repo. One command instead of a hand-written `kannaka remember`:
 *
 *   node scripts/remember-said.js --surface bluesky,mastodon \
 *     --url https://bsky.app/profile/…/post/… \
 *     --composer "Claude Code session (correction to the 11-06 teaser)" \
 *     "A correction: yesterday's post retold a story from the oration as if it were mine. It was not."
 *
 *   node scripts/remember-said.js --surface "OpenClawCity DM" --private --file reply.txt
 *
 * Options:
 *   --surface <a,b>    where it was said (repeatable or comma-separated); required
 *   --url <u>          a link to it (repeatable, up to 6 kept)
 *   --composer <who>   who wrote the words (default: "by hand (remember-said.js)")
 *   --context <text>   e.g. "in reply to @someone"
 *   --private          a private message: labelled so, text kept off the swarm bus
 *   --importance <x>   0..1 (default 0.50, voice-writeback's IMPORTANCE)
 *   --file <path>      read the text from a file instead of the arguments
 *   --stdin-json       everything from standard input instead, as one JSON object
 *                      {text, surface, url, composer, context, private, importance}:
 *                      for words that must be on no command line and in no file
 *   --dry-run          print the memory that would be stored; store nothing
 *   --help             this text; runs nothing
 *
 * It stores into the store KANNAKA_BIN / KANNAKA_DATA_DIR resolve to, so run it
 * where her store lives (O1: cd ~/kannaka-radio && node scripts/remember-said.js …).
 * KANNAKA_VOICE_WRITEBACK=0 and KANNAKA_READONLY=1 skip it as they skip every
 * write-back; KANNAKA_VOICE_WRITEBACK=force overrides READONLY.
 *
 * Exit: 0 stored (or identical text already stored inside the window), 1 not
 * stored, 2 usage error, 3 not stored because the installed kannaka is too old
 * to take text on standard input.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const voiceWriteback = require(path.join(__dirname, "..", "server", "voice-writeback"));

const USAGE = fs.readFileSync(__filename, "utf8").split("\n")
  .slice(2, 38).map((l) => l.replace(/^ \* ?/, "")).join("\n");

function parseArgs(argv) {
  const o = { surfaces: [], urls: [], composer: null, context: null, private: false,
    importance: null, file: null, stdinJson: false, dryRun: false, help: false, words: [] };
  const take = (i, name) => {
    if (i + 1 >= argv.length) throw new Error(`${name} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--surface": o.surfaces.push(...take(i, a).split(",").map((s) => s.trim()).filter(Boolean)); i++; break;
      case "--url": o.urls.push(take(i, a)); i++; break;
      case "--composer": o.composer = take(i, a); i++; break;
      case "--context": o.context = take(i, a); i++; break;
      case "--importance": {
        const v = Number(take(i, a)); i++;
        if (!Number.isFinite(v) || v < 0 || v > 1) throw new Error("--importance must be a number from 0 to 1");
        o.importance = v; break;
      }
      case "--file": o.file = take(i, a); i++; break;
      case "--stdin-json": o.stdinJson = true; break;
      case "--private": o.private = true; break;
      case "--dry-run": o.dryRun = true; break;
      case "--help": case "-h": o.help = true; break;
      default:
        if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
        o.words.push(a);
    }
  }
  return o;
}

/**
 * The options from a JSON object on standard input. An error names the field,
 * never what came: a JSON parser's own message quotes its input.
 */
function fromJson(raw, o) {
  let r;
  try { r = JSON.parse(raw); } catch (_) { throw new Error("standard input is not a JSON object"); }
  if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error("standard input is not a JSON object");
  const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
  for (const k of ["text", "composer", "context"]) if (r[k] != null && typeof r[k] !== "string") throw new Error(`"${k}" must be a string`);
  // Not split on commas: a surface here is a value, not something typed.
  const strings = (k) => { const v = list(r[k]); if (v.some((x) => typeof x !== "string")) throw new Error(`"${k}" must be a string or a list of strings`); return v.map((x) => x.trim()).filter(Boolean); };
  // A private message mistaken for a public one would be announced with its words.
  if (r.private != null && typeof r.private !== "boolean") throw new Error('"private" must be true or false');
  if (r.importance != null && !(typeof r.importance === "number" && r.importance >= 0 && r.importance <= 1)) throw new Error('"importance" must be a number from 0 to 1');
  return { ...o, words: [r.text || ""], surfaces: strings("surface"), urls: strings("url"), composer: r.composer || null,
    context: r.context || null, private: r.private === true, importance: r.importance == null ? null : r.importance };
}

/**
 * @param {string[]} argv
 * @param {{ out?: function, err?: function, stdin?: function }} [io]
 * @returns {Promise<number>} the exit code
 */
async function main(argv, io = {}) {
  const out = io.out || ((s) => console.log(s));
  const err = io.err || ((s) => console.error(s));
  let o;
  try { o = parseArgs(argv); } catch (e) { err(`remember-said: ${e.message}\n\n${USAGE}`); return 2; }
  if (o.help) { out(USAGE); return 0; }
  if (o.stdinJson) {
    if (o.words.length || o.file || o.surfaces.length || o.urls.length || o.composer || o.context || o.private || o.importance != null) {
      err("remember-said: with --stdin-json everything comes from standard input"); return 2;
    }
    try { o = fromJson((io.stdin || (() => fs.readFileSync(0, "utf8")))(), o); } catch (e) { err(`remember-said: ${e.message}`); return 2; }
  }
  let text = o.words.join(" ");
  if (o.file) {
    if (text) { err("remember-said: give the text OR --file, not both"); return 2; }
    try { text = fs.readFileSync(o.file, "utf8"); } catch (e) { err(`remember-said: cannot read ${o.file}: ${e.message}`); return 2; }
  }
  if (!text.trim()) { err(`remember-said: no text given\n\n${USAGE}`); return 2; }
  if (o.surfaces.length === 0) { err("remember-said: --surface is required (where was it said?)"); return 2; }

  const p = {
    text,
    results: o.surfaces.map((name) => ({ name, ok: true })),
    links: o.urls,
    composer: o.composer || "by hand (remember-said.js)",
    private: o.private,
    context: o.context || undefined,
    importance: o.importance == null ? undefined : o.importance,
  };

  if (o.dryRun) {
    out(voiceWriteback.buildMemoryText({
      text, surfaces: o.surfaces, composer: p.composer, urls: o.urls,
      private: o.private, context: p.context,
    }));
    const why = voiceWriteback.skipReason(p);
    out(`\n(dry run: nothing stored${why ? `; a real run would skip — ${why}` : ""})`);
    return 0;
  }

  const r = await voiceWriteback.rememberPublication(p);
  await voiceWriteback.flush();
  if (r.stored) { out("stored"); return 0; }
  // Only a COMPLETED store counts; "being stored by another process" is not.
  if (r.alreadyStored) { out(`already stored — ${r.reason}`); return 0; }
  err(`not stored — ${r.reason || "unknown"}`);
  return r.tooOld ? 3 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; },
    (e) => { console.error(`remember-said: ${e && e.message}`); process.exitCode = 1; });
}

module.exports = { main, parseArgs };
