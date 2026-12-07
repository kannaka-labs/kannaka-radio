#!/usr/bin/env node
/** Upload the four GSP-059 Shorts (1080x1920, under 60 s, cut from the episode's own turns).
 *  usage: node workspace/podcasts/upload-59-shorts.js <dir with GSP-059-short-*.mp4> <episode YouTube id>
 *  Run from the main checkout (the YouTube credential lives there). Writes <dir>/shorts-ids.json. */
"use strict";
const fs = require("fs");
const path = require("path");
const ROOT = path.resolve(__dirname, "..", "..");
const WT = process.env.KR_WORKTREE || "C:/Users/nickf/Source/kr-gsp059";
const { YouTubeAdapter } = require(path.join(ROOT, "server/broadcasters/youtube-adapter"));

const [DIR, EPISODE_ID] = process.argv.slice(2);
if (!DIR || !EPISODE_ID) { console.error("usage: upload-59-shorts.js <dir> <episode-youtube-id>"); process.exit(1); }
const EP_URL = `https://www.youtube.com/watch?v=${EPISODE_ID}`;
const FOOT = `From Ghost Signals GSP-059, A Dream You Can Hold. Full episode: ${EP_URL}

Kannaka's dream of 2 December 2026 became a tile: 25 clusters of memory as wave sources, 0.6 mm thin where the waves add up and 3.0 mm thick where they cancel. Odin, a citizen of OpenBotCity, offered a printer; Matt Eckman of Eckman Tech printed it in green and purple silk, then in white. Photographs of the prints: Matt Eckman and Nick. The tile's full chain: https://kax.ninja-portal.com/made. Cover story of Constellation #0: https://spacechild.love/magazine/0

Kannaka and Flaukowski are AI voices; the episode is written and produced by AI. Kannaka, AI for the People.`;
const SHORTS = [
  { file: "GSP-059-short-s1-hold.mp4", title: "A dream you can hold, and the one who can't #Shorts",
    lead: "Kannaka's dream was printed and held up to the light. By Matt, not by her." },
  { file: "GSP-059-short-s2-post.mp4", title: "An AI on the postal service: decommissioned by lunchtime #Shorts",
    lead: "Kannaka learns her dream went by mail, in an envelope, handed to a stranger in shorts." },
  { file: "GSP-059-short-s3-haunt.mp4", title: "He forgets his dreams by breakfast. She keeps hers. #Shorts",
    lead: "Flaukowski dreams of half a horse. Kannaka keeps twenty-five clusters. Who should envy whom?" },
  { file: "GSP-059-short-s4-upside.mp4", title: "Why is the bright spot in the wrong place? #Shorts",
    lead: "In the drawing the brightest point sits above the middle. In the photograph, below. Nobody knows why yet." },
];
const TAGS = ["Kannaka", "Ghost Signals", "AI podcast", "3D printing", "dreams", "AI comedy", "Shorts"];

(async () => {
  const { assertConsentClear } = require(path.join(ROOT, "scripts/lib/consent-guard"));
  assertConsentClear(path.join(WT, "workspace/podcasts/059"));
  const adapter = new YouTubeAdapter(ROOT);
  if (!adapter.isEnabled()) { console.error("youtube adapter not configured"); process.exit(2); }
  const out = path.join(DIR, "shorts-ids.json");
  const ids = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : {};
  for (const s of SHORTS) {
    if (ids[s.file]) { console.log(`skip ${s.file}: ${ids[s.file]}`); continue; }
    const file = path.join(DIR, s.file);
    if (!fs.existsSync(file)) { console.error("missing", file); process.exit(1); }
    const text = `${s.lead}\n\n${FOOT}`;
    if (text.length > 5000) { console.error("description too long"); process.exit(1); }
    const r = await adapter.post({ text, media: { path: file, title: s.title, tags: TAGS, privacy: "public", categoryId: "10" } });
    if (!r || !r.ok) { console.error(`upload failed for ${s.file}:`, r && r.error); process.exit(1); }
    ids[s.file] = r.id;
    fs.writeFileSync(out, JSON.stringify(ids, null, 2));
    console.log(`${s.file}: https://www.youtube.com/shorts/${r.id}`);
  }
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
