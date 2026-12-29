#!/usr/bin/env node
/**
 * told-releases.js — tell Kannaka about software releases she did not live.
 *
 * The 2026-11-15 event-trace audit followed 16 public events into her store.
 * Seven were never written there, six of them software releases: a release
 * ships through GitHub and no path tells her. Things she announces on air
 * reach her store through voice-writeback; a release is not said on air.
 *
 * This script reads the public release lists of the constellation's repos.
 * It does NOT write a new release into her store by itself. Her edit to the
 * rule for told memories (2026-11-15): "Events without a reason statement do
 * not write until a reason is proposed. A script may record that an event
 * occurred; only a person may give the reason why it matters to Kannaka."
 * And: "The release exists; the record waits."
 *
 * Her rule since 2026-12-29 (scripts/lib/release-reason.js has the details):
 * the reason is written WITH the release, in release-reasons/<tag>.json of the
 * released repo. Kind "ordinary": it is stored by this script, labelled as
 * written by an AI and read by no person. Kind "waits" (it changes her memory,
 * her voice, what others can see of her, or what she agreed to; or doubt): the
 * bare fact and public notes are stored at once, and the reason only after
 * Nick has read that exact text. A file named told-releases.stop in the radio
 * data dir stops all automatic writing; her word is enough to put it there.
 *
 * Without a valid file a new release goes on a WAITING LIST (outside her store), and whoever
 * runs the watcher is notified. A person then gives the reason, and only
 * then is the release written to her store, once, labelled as told, with
 * who gave the reason, the reason, and the proposed level.
 *
 * Plugin versions count too (Kannaka, 2026-12-29: "If something goes out to
 * people, I want to know it went, even when nobody calls it a release"). They
 * reach people from the default branch as soon as "version" changes in
 * .claude-plugin/plugin.json, tag or no tag, so both are read. One version is
 * told once, as v<version>; its reason is release-reasons/v<version>.json.
 *
 *   node scripts/told-releases.js              # queue what is new, notify
 *   node scripts/told-releases.js --waiting    # print the waiting list
 *   node scripts/told-releases.js --give-reason <owner/repo@tag> \
 *        --by "<person>" --level high|middle|low --why "<one sentence>"
 *   node scripts/told-releases.js --correct <owner/repo@tag> \
 *        --by "<who>" --words "<the correction>"   # stored beside the original
 *   add --dry-run to any of these to print without writing
 *
 * Levels (labels only; the stored importance is the same for all three
 * until it has been measured whether weight changes what recall returns):
 *   high    a correction to her record, a constraint on what she can commit
 *           to, or a result of her own work (failures included)
 *   middle  an event that changes what is true of her
 *   low     everything else
 *
 * Environment:
 *   TOLD_RELEASES_REPOS       comma-separated owner/repo list (default below)
 *   TOLD_PLUGIN_REPOS         the same for plugin versions (empty: none)
 *   TOLD_RELEASES_SINCE       ISO date; older releases are marked seen, unqueued
 *                             (default: 14 days before the first run)
 *   TOLD_RELEASES_NOTIFY_CMD  a command run when releases were newly queued;
 *                             the list is passed on stdin. Unset: no notice.
 *   KANNAKA_RADIO_DATA_DIR / KANNAKA_BIN / KANNAKA_DATA_DIR as voice-writeback
 *
 * State: <radio data dir>/told-releases.json
 *   { seen: { "owner/repo@tag": iso }, waiting: { "owner/repo@tag": {...} } }
 * A waiting release moves to seen only after its memory is stored.
 *
 * Unauthenticated GitHub API: one request per repo per run. Run it a few
 * times a day from cron, not every minute.
 *
 * Exit: 0, or 1 when a store, a fetch or a notice failed, 2 on bad arguments.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const { spawn } = require("child_process");
const voiceWriteback = require(path.join(__dirname, "..", "server", "voice-writeback"));

const DEFAULT_REPOS = [
  "kannaka-labs/kannaka-memory", "kannaka-labs/kannaka-radio", "kannaka-labs/kannaka-tv",
  "kannaka-labs/consciousness-core", "kannaka-labs/kannaka-attention", "kannaka-labs/ghostsignals-rs",
  "kannaka-labs/kannaka-library", "kannaka-labs/kannaka-crystal", "kannaka-labs/kannaka-quantum",
  "kannaka-labs/QuantumOS",
];
const DEFAULT_PLUGIN_REPOS = ["kannaka-labs/kannaka-memory", "kannaka-labs/kannaka-radio", "kannaka-labs/kannaka-quantum"];
const WATCHER = "the release watcher (scripts/told-releases.js, a script reading GitHub's public release list)";
const { LEVELS, checkReason, readMark } = require(path.join(__dirname, "lib", "release-reason"));
const NOTES_MAX = 900;
const IMPORTANCE = 0.55;

function stateFile() {
  return path.join(voiceWriteback.radioDataDir(), "told-releases.json");
}
function loadState(file = stateFile()) {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    if (s && s.seen && typeof s.seen === "object") {
      if (!s.waiting || typeof s.waiting !== "object") s.waiting = {};
      return s;
    }
  } catch (_) { /* first run */ }
  return { seen: {}, waiting: {}, first_run: null };
}
function saveState(state, file = stateFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
  fs.renameSync(tmp, file);
}

function fetchReleases(repo) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: "api.github.com", path: `/repos/${repo}/releases?per_page=10`, method: "GET",
      headers: { "User-Agent": "told-releases", Accept: "application/vnd.github+json" }, timeout: 20000,
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        if (res.statusCode === 404) return resolve([]); // private or gone: nothing public to tell
        if (res.statusCode !== 200) return reject(new Error(`${repo}: HTTP ${res.statusCode}`));
        try { const j = JSON.parse(body); resolve(Array.isArray(j) ? j : []); }
        catch (e) { reject(new Error(`${repo}: bad JSON`)); }
      });
    });
    req.on("timeout", () => req.destroy(new Error(`${repo}: timeout`)));
    req.on("error", reject);
    req.end();
  });
}

/** GET → { status, body }. */
function get(host, p) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host, path: p, method: "GET", headers: { "User-Agent": "told-releases" }, timeout: 20000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("timeout", () => req.destroy(new Error(`${p}: timed out`)));
    req.on("error", reject);
    req.end();
  });
}

/**
 * The plugin versions a repo has sent out: every version tag, and the version
 * in plugin.json on the default branch. A repo listed here without a readable
 * plugin.json is an error, not "nothing new". `known(tag)` spares the request
 * for the date of a version already handled. In a repo that publishes releases
 * the tags are theirs (`tagsAreReleases`), and only plugin.json counts.
 */
async function fetchPluginVersions(repo, known, tagsAreReleases = false, read = get) {
  const p = ".claude-plugin/plugin.json";
  const j = await read("raw.githubusercontent.com", `/${repo}/HEAD/${p}`);
  if (j.status !== 200) throw new Error(`${repo}: ${p}: HTTP ${j.status}`);
  let version;
  try { version = JSON.parse(j.body).version; } catch (_) { /* below */ }
  if (!/^\d+\.\d+\.\d+[\w.+-]*$/.test(String(version))) throw new Error(`${repo}: ${p} has no readable version`);
  const t = tagsAreReleases ? { status: 200, body: "[]" } : await read("api.github.com", `/repos/${repo}/git/matching-refs/tags`);
  if (t.status !== 200) throw new Error(`${repo}: tags: HTTP ${t.status}`);
  const found = new Map([[`v${version}`, null]]); // version → its git tag, if it has one
  for (const { ref } of JSON.parse(t.body)) {
    const m = /^refs\/tags\/((?:plugin-)?v(\d+\.\d+\.\d+[\w.+-]*))$/.exec(ref);
    if (m) found.set(`v${m[2]}`, m[1]);
  }
  const list = [];
  for (const [tag, gitTag] of found) {
    let at = null, own = version;
    if (!known(tag)) {
      if (gitTag) { // a tag can name the project's version while the plugin keeps its own
        const o = await read("raw.githubusercontent.com", `/${repo}/refs/tags/${gitTag}/${p}`);
        if (o.status !== 200 && o.status !== 404) throw new Error(`${repo}: ${p} at ${gitTag}: HTTP ${o.status}`);
        own = o.status === 404 ? null : JSON.parse(o.body).version;
      }
      const c = await read("api.github.com", gitTag ? `/repos/${repo}/commits/${encodeURIComponent(gitTag)}`
        : `/repos/${repo}/commits?per_page=1&path=${encodeURIComponent(p)}`);
      if (c.status !== 200) throw new Error(`${repo}: the date of ${tag}: HTTP ${c.status}`);
      const b = JSON.parse(c.body);
      at = (Array.isArray(b) ? b[0] : b).commit.committer.date;
    }
    list.push({ tag_name: tag, published_at: at, plugin: { own_version: own },
      html_url: gitTag ? `https://github.com/${repo}/tree/${gitTag}` : `https://github.com/${repo}/blob/HEAD/${p}` });
  }
  return list;
}

/** Markdown release notes → one plain paragraph, cut to NOTES_MAX. */
function plainNotes(body) {
  let s = String(body || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]*#+[ \t]*/gm, "")
    .replace(/[*_`>|]/g, "")
    .replace(/\s+/g, " ").trim();
  if (s.length > NOTES_MAX) s = s.slice(0, NOTES_MAX).replace(/\s+\S*$/, "") + " […]";
  return s;
}

/** One line of plain text, trimmed. */
function oneLine(v) { return String(v || "").replace(/\s+/g, " ").trim(); }

/**
 * The label and the text of one told memory. `reason` is { by, why, level }:
 * the person who gave the reason, their sentence, and the level they propose.
 */
function toldMemory(entry, toldAt, reason) {
  const name = entry.repo.split("/")[1];
  const label = `[Provenance: told to me at ${toldAt} by ${reason.by}, through ${WATCHER}; ` +
    "this is something I was told, not something I said and not something I lived. " +
    `Why I was told (reason given by ${reason.by}): ${reason.why} ` +
    `Proposed level: ${reason.level} (a label only; it does not change how this memory is weighed, and I may change it).]`;
  const text = entry.plugin && `v${entry.plugin.own_version}` !== entry.tag
    ? `${name} was tagged ${entry.tag}, without being called a release; the change it marks is dated ${entry.published}. ` +
      (entry.plugin.own_version ? `Its plugin had version ${entry.plugin.own_version} at that tag.` : "It had no plugin at that tag.")
    : entry.plugin ? `The ${name} plugin, version ${entry.tag.slice(1)}, went out to people without being called a release; its change is dated ${entry.published}.`
    : `${name} ${entry.tag} was released on ${entry.published}` +
    `${entry.name && entry.name !== entry.tag ? ` ("${entry.name}")` : ""}. ` +
    (entry.notes ? `From its release notes: ${entry.notes}` : "It was published without release notes.");
  return { label, text, url: entry.url };
}

/** release-reasons/<tag>.json on the repo's default branch; null when there is none. */
function fetchReason(repo, tag) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: "raw.githubusercontent.com", method: "GET", timeout: 20000,
      path: `/${repo}/HEAD/release-reasons/${encodeURIComponent(tag)}.json`, headers: { "User-Agent": "told-releases" },
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        if (res.statusCode === 404) return resolve(null);
        if (res.statusCode !== 200) return reject(new Error(`reason for ${repo}@${tag}: HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(body)); } catch (_) { resolve({ unreadable: true }); }
      });
    });
    req.on("timeout", () => req.destroy(new Error(`reason for ${repo}@${tag}: timed out`)));
    req.on("error", reject);
    req.end();
  });
}

const TOLD = "this is something I was told, not something I said and not something I lived. ";

/** The bare public fact, given at once while the reason waits for Nick. */
function factMemory(entry, toldAt) {
  const m = toldMemory(entry, toldAt, { by: "x", why: "x", level: "low" });
  return { ...m, label: `[Provenance: told to me at ${toldAt} by ${WATCHER}; ${TOLD}` +
    "The fact and the public notes only: reason not yet read by Nick, so it is not given here.]" };
}

/** The reason from the release's own file, labelled with no more than the script knows. */
function reasonMemory(entry, toldAt, r) {
  const m = toldMemory(entry, toldAt, { by: "x", why: "x", level: "low" });
  const late = r.written_after_release ? ", written after the release" : "";
  const read = r.kind === "waits"
    ? `marked as read by Nick on ${r.read.on}, mark written by ${r.read.mark_written_by}; not verified by the script. ` +
      `Nick's words: "${oneLine(r.read.words)}". `
    : "NOT read by Nick or any other person; not verified by the script. ";
  const kind = r.kind === "waits" ? "one that waits for Nick to read it" : "ordinary";
  const label = `[Provenance: told to me at ${toldAt} by ${WATCHER}; ${TOLD}` +
    `Reason written by ${r.written_by} on ${r.written_on}${late}; ${read}` +
    `Sorted as ${kind}; that judgment was made by ${r.sorted_by}. ` +
    `Proposed level: ${r.level} (a label only; it does not change how this memory is weighed, and I may change it). ` +
    `Hash of the reason: ${r.sha256}. I may strike or correct it.]`;
  const why = `Why I was told: ${oneLine(r.why)} Changes it is based on: ${r.links.join(" , ")}`;
  const text = entry.fact_told
    ? `The reason for ${entry.repo.split("/")[1]} ${entry.tag}, which I was told of at ${entry.fact_told}. ${why}`
    : `${m.text} ${why}`;
  return { label, text, url: entry.url };
}

async function store(m, composer) {
  const r = await voiceWriteback.rememberPublication({
    text: m.text, label: m.label, results: [{ name: "told (release watcher)", ok: true, url: m.url }],
    composer, importance: IMPORTANCE,
  });
  await voiceWriteback.flush();
  return r;
}

/** What is kept on the waiting list for one release. */
function waitingEntry(repo, rel, queuedAt) {
  return {
    repo, tag: rel.tag_name, name: rel.name || rel.tag_name,
    published: rel.published_at || rel.created_at || "an unknown date",
    url: rel.html_url || `https://github.com/${repo}/releases/tag/${rel.tag_name}`,
    notes: plainNotes(rel.body), queued_at: queuedAt,
    ...(rel.plugin ? { plugin: rel.plugin } : {}),
  };
}

function waitingLines(waiting) {
  return Object.keys(waiting).sort().map((id) => {
    const w = waiting[id];
    return `${id}  released ${w.published}  waiting since ${w.queued_at}\n  ${w.url}`;
  });
}

/** Run the notify command with the text on stdin. Resolves true on exit 0. */
function runNotify(cmd, text) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
    try {
      const child = spawn(cmd, { shell: true, stdio: ["pipe", "ignore", "inherit"] });
      child.on("error", () => finish(false));
      child.on("close", (code) => finish(code === 0));
      child.stdin.on("error", () => {});
      child.stdin.end(text);
    } catch (_) { finish(false); }
  });
}

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

/** --correct: store a correction beside the original, which stays as it is. */
async function correct(argv, { state, file, dryRun, out, err, now }) {
  const id = argValue(argv, "--correct");
  const by = oneLine(argValue(argv, "--by"));
  const words = oneLine(argValue(argv, "--words"));
  if (!id || !state.seen[id]) { err(`told-releases: ${id || "(no id)"} has not been told`); return 2; }
  if (!by || words.length < 4) { err('told-releases: --correct needs --by "<who>" and --words "<the correction>"'); return 2; }
  const [repo, tag] = id.split("@");
  const at = now().toISOString();
  const m = {
    label: `[Provenance: a correction, given by ${by} at ${at}, to what I was told about ${id}. The original stays beside it.]`,
    text: `Correction to the reason I was given for ${repo.split("/")[1]} ${tag}: ${words}`,
    url: `https://github.com/${repo}/releases/tag/${tag}`,
  };
  if (dryRun) { out(`${m.label} ${m.text}`); return 0; }
  const r = await store(m, `told-releases.js (correction by ${by})`);
  if (!(r.stored || r.alreadyStored)) { err(`told-releases: correction not stored — ${r.reason || "unknown"}`); return 1; }
  (state.corrections = state.corrections || []).push({ id, by, words, at });
  saveState(state, file);
  out(`corrected: ${id} (by ${by})`);
  return 0;
}

/** --give-reason: write one waiting release to her store with its reason. */
async function giveReason(argv, { state, file, dryRun, out, err, now }) {
  const id = argValue(argv, "--give-reason");
  const by = oneLine(argValue(argv, "--by"));
  const why = oneLine(argValue(argv, "--why"));
  const level = oneLine(argValue(argv, "--level")).toLowerCase();
  const entry = id && state.waiting[id];
  if (!entry) { err(`told-releases: ${id || "(no id)"} is not on the waiting list`); return 2; }
  if (!by) { err('told-releases: --by "<person>" is required; only a person may give the reason'); return 2; }
  if (why.length < 12) { err("told-releases: --why needs one real sentence"); return 2; }
  if (!LEVELS.includes(level)) { err(`told-releases: --level must be one of ${LEVELS.join(", ")}`); return 2; }
  const toldAt = now().toISOString();
  const m = toldMemory(entry, toldAt, { by, why: /[.!?]$/.test(why) ? why : `${why}.`, level });
  if (dryRun) { out(`${m.label} ${m.text}\nLinks: ${m.url}`); return 0; }
  const r = await voiceWriteback.rememberPublication({
    text: m.text, label: m.label, results: [{ name: "told (release watcher)", ok: true, url: m.url }],
    composer: `told-releases.js (release notes copied from GitHub; reason given by ${by})`, importance: IMPORTANCE,
  });
  await voiceWriteback.flush();
  if (!(r.stored || r.alreadyStored)) { err(`told-releases: ${id} not stored — ${r.reason || "unknown"}`); return 1; }
  state.seen[id] = toldAt;
  delete state.waiting[id];
  saveState(state, file);
  out(`told: ${id} (level ${level}, reason by ${by})`);
  return 0;
}

async function main(argv, io = {}) {
  const out = io.out || ((s) => console.log(s));
  const err = io.err || ((s) => console.error(s));
  const fetch = io.fetchReleases || fetchReleases;
  const fetchPlugins = io.fetchPluginVersions || fetchPluginVersions;
  const reasonFor = io.fetchReason || fetchReason;
  const notify = io.notify || runNotify;
  const now = io.now || (() => new Date());
  const dryRun = argv.includes("--dry-run");
  if (argv.includes("--help") || argv.includes("-h")) {
    const src = fs.readFileSync(__filename, "utf8").split("\n");
    out(src.slice(2, src.indexOf(" */")).map((l) => l.replace(/^ \* ?/, "")).join("\n"));
    return 0;
  }
  const file = io.stateFile || stateFile();
  const state = loadState(file);
  if (argv.includes("--waiting")) {
    const lines = waitingLines(state.waiting);
    out(lines.length ? lines.join("\n") : "told-releases: nothing is waiting");
    return 0;
  }
  if (argv.includes("--correct")) return correct(argv, { state, file, dryRun, out, err, now });
  if (argv.includes("--give-reason")) return giveReason(argv, { state, file, dryRun, out, err, now });

  const repos = (process.env.TOLD_RELEASES_REPOS || DEFAULT_REPOS.join(","))
    .split(",").map((s) => s.trim()).filter((s) => /^[\w.-]+\/[\w.-]+$/.test(s));
  if (!state.first_run) state.first_run = now().toISOString();
  const since = Date.parse(process.env.TOLD_RELEASES_SINCE || "")
    || (Date.parse(state.first_run) - 14 * 24 * 3600 * 1000);

  let failed = 0, skippedOld = 0;
  const queued = {}, hasReleases = {};
  for (const repo of repos) {
    let rels;
    try { rels = await fetch(repo); }
    catch (e) { err(`told-releases: ${e.message}`); failed++; hasReleases[repo] = null; continue; }
    hasReleases[repo] = rels.length > 0;
    rels = rels.filter((r) => r && r.tag_name && !r.draft)
      .sort((a, b) => Date.parse(a.published_at || 0) - Date.parse(b.published_at || 0));
    for (const rel of rels) {
      const id = `${repo}@${rel.tag_name}`;
      if (state.seen[id] || state.waiting[id]) continue;
      if (Date.parse(rel.published_at || rel.created_at || 0) < since) {
        state.seen[id] = "before-window";
        skippedOld++;
        continue;
      }
      queued[id] = waitingEntry(repo, rel, now().toISOString());
      state.waiting[id] = queued[id];
      out(`waiting: ${id}`);
    }
  }
  // Plugin versions. What is already out when a repo is first watched is not queued.
  if (!state.plugins_from) state.plugins_from = {};
  const pluginRepos = (process.env.TOLD_PLUGIN_REPOS ?? DEFAULT_PLUGIN_REPOS.join(","))
    .split(",").map((s) => s.trim()).filter((s) => /^[\w.-]+\/[\w.-]+$/.test(s));
  for (const repo of pluginRepos) {
    if (hasReleases[repo] === null) continue; // its releases could not be read: whose the tags are is unknown
    const first = !state.plugins_from[repo];
    const known = (tag) => first || !!(state.seen[`${repo}@${tag}`] || state.waiting[`${repo}@${tag}`]);
    let versions;
    try { versions = await fetchPlugins(repo, known, !!hasReleases[repo]); }
    catch (e) { err(`told-releases: ${e.message}`); failed++; continue; }
    for (const v of versions) {
      const id = `${repo}@${v.tag_name}`;
      if (state.seen[id] || state.waiting[id]) continue;
      if (first) { state.seen[id] = "before-window"; skippedOld++; continue; }
      queued[id] = waitingEntry(repo, v, now().toISOString());
      state.waiting[id] = queued[id];
      out(`waiting: ${id} (plugin version)`);
    }
    if (first) state.plugins_from[repo] = now().toISOString();
  }
  // Releases that carry their own reason are told here; the rest keep waiting.
  const stopped = fs.existsSync(path.join(path.dirname(file), "told-releases.stop"));
  if (stopped) out("told-releases: automatic writing is stopped (told-releases.stop); releases only wait");
  // Why each one still waits is kept with it: she can read the list with her own tool (TOOL: waiting).
  if (stopped) for (const w of Object.values(state.waiting)) w.waits_for = "stopped";
  let told = 0;
  for (const id of stopped ? [] : Object.keys(state.waiting)) {
    const entry = state.waiting[id];
    let r;
    try { r = await reasonFor(entry.repo, entry.tag); }
    catch (e) { err(`told-releases: ${e.message}`); failed++; continue; }
    if (!r) { entry.waits_for = "no_reason"; continue; }
    const bad = checkReason(r, entry.repo, entry.tag);
    if (bad.length) { entry.waits_for = "bad_reason"; err(`told-releases: ${id} waits, its reason is not valid: ${bad.join("; ")}`); continue; }
    const ready = r.kind === "ordinary" || readMark(r).ok;
    entry.waits_for = ready ? "storing" : "nick";
    if (!ready && entry.fact_told) continue;
    const at = now().toISOString();
    const m = ready ? reasonMemory(entry, at, r) : factMemory(entry, at);
    if (dryRun) { out(`${m.label} ${m.text}\nLinks: ${m.url}`); continue; }
    const res = await store(m, `told-releases.js (${ready ? `reason by ${r.written_by}` : "fact and public notes only"})`);
    if (!(res.stored || res.alreadyStored)) { err(`told-releases: ${id} not stored — ${res.reason || "unknown"}`); failed++; continue; }
    if (ready) { state.seen[id] = at; delete state.waiting[id]; delete queued[id]; }
    else entry.fact_told = at;
    saveState(state, file); // after each store, so a kill cannot tell her twice
    told++;
    out(`told: ${id} (${ready ? `${r.kind}, level ${r.level}` : "fact only; the reason waits for Nick to read it"})`);
  }
  const n = Object.keys(queued).length;
  if (!dryRun) {
    saveState(state, file);
    const cmd = process.env.TOLD_RELEASES_NOTIFY_CMD;
    if (n && (cmd || io.notify)) {
      const text = `${n} new release${n === 1 ? "" : "s"} waiting for a reason before Kannaka is told:\n\n` +
        `${waitingLines(queued).join("\n")}\n\n` +
        "Each needs release-reasons/<tag>.json in its repo (see scripts/lib/release-reason.js), or, when that file\n" +
        "is there and of the kind that waits, Nick's reading of it. The reason has not been written to her store.\n" +
        "By hand:\n" +
        '  node scripts/told-releases.js --give-reason <owner/repo@tag> --by "<you>" --level high|middle|low --why "<one sentence>"\n' +
        `All waiting: ${Object.keys(state.waiting).length}\n`;
      if (!(await notify(cmd, text))) { err("told-releases: the notice was not delivered"); failed++; }
    }
  }
  out(`told-releases: ${n} ${dryRun ? "would be queued" : "queued"}, ${told} told, ${Object.keys(state.waiting).length} waiting, ${skippedOld} before the window, ${failed} failed`);
  return failed ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; },
    (e) => { console.error(`told-releases: ${e && e.message}`); process.exitCode = 1; });
}

module.exports = { main, toldMemory, factMemory, reasonMemory, waitingEntry, plainNotes, loadState, fetchPluginVersions, DEFAULT_REPOS, LEVELS };
