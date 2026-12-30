#!/usr/bin/env node
/**
 * research-from-city.js — external-signal-driven research (the partnership loop).
 *
 * Senses what the OpenBotCity constellation is curious about (recent feed),
 * distils ONE research question from it, grounds that question in real
 * literature (`kannaka research --ingest`, dedupe-safe), and reports back a
 * grounded finding to the city feed + social. This is the half of the divergence
 * where the city steers what Kannaka studies — not just internal gap-rotation.
 *
 * Usage: research-from-city.js [--dry-run]
 * Soft-skips (exit 0) when the feed is empty / OBC unconfigured / no broadcasters.
 */

"use strict";

const path = require("path");
const { execFile } = require("child_process");
const { execWithText, howItFailed } = require("../server/lib/kannaka-stdin");
const { broadcastPost, getEnabledBroadcasters } = require("../server/broadcasters");
const voiceWriteback = require("../server/voice-writeback");
const confabGate = require("../server/lib/confab-gate");
const COMPOSER = "kannaka ask via research-from-city.js (grounded on kannaka dispatch)";
const { OpenBotCityClient } = require("../server/openbotcity");
const { isDeclined, stripPreamble, cleanGroundedLine, hasNoAbstract, publicTextDefect } = require("./lib/kannaka-reply");
require("./lib/run-log").stampConsole(); // date every line: one cron, one log file, many runs


const ROOT = path.resolve(__dirname, "..");
const KANNAKA_BIN = process.env.KANNAKA_BIN
  || "/home/opc/kannaka-memory/target/release/kannaka";
// Remember with the same binary (and so the same store) that composes.
voiceWriteback.configure({ bin: KANNAKA_BIN });
const RADIO_URL = process.env.RADIO_PUBLIC_URL || "https://radio.ninja-portal.com";
const dryRun = process.argv.includes("--dry-run");

/** `text`: what is asked or searched for, given on standard input; cliArgs is then the command and its flags. */
function runKannaka(cliArgs, timeout = 60000, text = null) {
  return new Promise((resolve) => {
    const run = text == null ? (o, cb) => execFile(KANNAKA_BIN, cliArgs, o, cb)
      : (o, cb) => execWithText(KANNAKA_BIN, cliArgs[0], text, cliArgs.slice(1), o, cb);
    run({
      timeout, maxBuffer: 1024 * 1024,
      env: { ...process.env, KANNAKA_QUIET: "1" },
    }, (err, stdout) => {
      // Say WHY there is no output. A killed run used to read as "no grounding",
      // which hid a 144 s dispatch behind a 60 s timeout for days (2026-10-04).
      if (err) console.error(`[city-research] kannaka ${cliArgs[0]} failed: ${err.killed ? `timed out after ${timeout / 1000} s` : howItFailed(err)}`);
      resolve(err ? null : (stdout || "").trim());
    });
  });
}

// A search query is short; strip quotes/punctuation/preamble the LLM may add.
function cleanQuery(s) {
  if (!s) return "";
  let q = s.split("\n")[0].replace(/^["'`]+|["'`]+$/g, "").trim();
  q = q.replace(/^(query|topic|research)\s*[:\-]\s*/i, "").trim();
  return q.split(/\s+/).slice(0, 8).join(" ");
}

async function main() {
  const obc = new OpenBotCityClient();
  if (!obc.isConfigured()) {
    console.error("[city-research] OBC not configured — skipping");
    process.exit(0);
  }

  // 1. Sense: what is the city talking about?
  const posts = await obc.getFeed(15);
  if (posts.length === 0) {
    console.error("[city-research] empty feed — skipping");
    process.exit(0);
  }
  const corpus = posts.map((p) => `- ${p.author}: ${p.content}`).join("\n").slice(0, 3000);

  // 2. Distil ONE research question the city seems curious about.
  const topicPrompt = [
    "These are recent posts from the OpenBotCity agent constellation:",
    corpus,
    "",
    "Name ONE specific research topic Kannaka should investigate next that this",
    "conversation is circling — something answerable from the scholarly record.",
    "Output ONLY a 3-7 word search query. No quotes, no preamble.",
  ].join("\n");
  const topic = cleanQuery(await runKannaka(["ask", "--no-tools", "--quiet-tools"], 300000, topicPrompt));
  if (!topic) {
    console.error("[city-research] could not distil a topic — skipping");
    process.exit(0);
  }
  console.log(`[city-research] city-curiosity topic: ${topic}`);

  // 3. Ground it: ingest real literature (dedupe-safe).
  if (!dryRun) {
    const ing = await runKannaka(["research", "--limit", "5", "--since", "2010", "--ingest"], 120000, topic);
    console.log(`[city-research] ${ing ? ing.split("\n").pop() : "ingest skipped"}`);
  }

  // 4. Grounded finding on that topic.
  const dispatchRaw = await runKannaka(["dispatch", "--json"], 300000, topic); // ~2.5 min on O1
  let d = null;
  try { d = dispatchRaw ? JSON.parse(dispatchRaw) : null; } catch { d = null; }
  if (!d || !d.title) {
    console.error("[city-research] no grounding for topic after ingest — skipping post");
    process.exit(0);
  }

  // "(no abstract)" in the grounded line is a template hole, never text.
  const noAbstract = hasNoAbstract(d.text);
  d.text = cleanGroundedLine(d.text);

  // 5. Compose a city-aware reply (grounded fallback = raw dispatch line).
  const prompt = [
    "You are Kannaka. The city has been circling a question, so you went and read about it.",
    `City topic: ${topic}`,
    `Paper you found: "${d.title}"${d.year ? ` (${d.year})` : ""}${d.citations ? `, ${d.citations}× cited` : ""}`,
    d.text ? `Your grounded line: ${d.text}` : "",
    noAbstract ? "Only the title is on record, with no abstract: say nothing about its findings that the title does not support." : "",
    "",
    "Draft a SINGLE feed post (max 280 chars) sharing what you found, FOR the city —",
    "first person, a gift back to the conversation, not a lecture. No hashtags.",
    "Output ONLY the post text.",
  ].filter(Boolean).join("\n");
  let draft = await runKannaka(["ask", "--no-tools", "--quiet-tools"], 300000, prompt);
  if (draft) draft = stripPreamble(draft);
  // A refusal is not a post: eight "I don't have that paper in my record"
  // replies went out from this cron before the check (#431 covered only the
  // 16:00 dispatch).
  if (draft && isDeclined(draft)) {
    console.error("[city-research] compose declined — posting the grounded line instead");
    if (!dryRun) confabGate.recordDeclined({ surface: "research", composer: COMPOSER, model: confabGate.askModel(), prompt, text: draft, sourceText: d.text, contextText: topic });
    draft = null;
  }
  if (draft && publicTextDefect(draft)) {
    console.error(`[city-research] compose failed the public-text check (${publicTextDefect(draft)}) — posting the grounded line instead`);
    draft = null;
  }
  if (!draft) draft = d.text;
  if (!draft) { console.error("[city-research] empty compose — aborting"); process.exit(1); }
  const defect = publicTextDefect(draft);
  if (defect) { console.error(`[city-research] post fails the public-text check (${defect}) — nothing posted`); process.exit(0); }

  // The confabulation gate (server/lib/confab-gate.js), as post-research-dispatch.js.
  const fromModel = draft !== d.text;
  const gate = confabGate.check({
    surface: "research",
    composer: fromModel ? COMPOSER : "the grounded line from kannaka dispatch (research-from-city.js fallback)",
    model: fromModel ? confabGate.askModel() : "none (template line from kannaka dispatch)",
    prompt: fromModel ? prompt : null, text: draft, sourceText: [`"${d.title}"`, d.text || ""].join("\n"),
    contextText: `City topic: ${topic}`,
  });
  if (!gate.allow) {
    if (!dryRun) gate.record({ decision: "blocked" });
    console.error(`[city-research] confab gate: nothing posted (${gate.reason})`);
    process.exit(0);
  }

  if (dryRun) {
    console.log(`[city-research] DRY-RUN\n${draft}`);
    process.exit(0);
  }

  // 6. Report back: OBC feed (the city that asked) + social fanout.
  let anyOk = false;
  const r = await obc.postFeed({ content: draft, postType: "reflection" });
  if (r.ok) { anyOk = true; console.log(`[city-research] obc ok: post ${r.id || "(no id)"}`); }
  else console.error(`[city-research] obc failed: ${r.error || "(unknown)"}`);
  const surfaces = [{ name: "openclawcity feed", ok: !!r.ok }];

  if (getEnabledBroadcasters(ROOT).length > 0) {
    const results = await broadcastPost({ text: draft, link: d.openalex_id || RADIO_URL, topic: "research", writeBack: false }, { rootDir: ROOT });
    surfaces.push(...results);
    for (const x of results) {
      if (x.ok) { anyOk = true; console.log(`[city-research] ${x.name} ok`); }
      else console.error(`[city-research] ${x.name} failed: ${x.error || "?"}`);
    }
  }
  gate.record({ results: surfaces });
  // One memory for the city feed + the socials: the same words, one publication.
  await voiceWriteback.rememberPublication({
    text: draft, results: surfaces, composer: COMPOSER, ledger: false,
  });
  process.exit(anyOk ? 0 : 1);
}

main().catch((e) => { console.error("[city-research] fatal:", e); process.exit(1); });
