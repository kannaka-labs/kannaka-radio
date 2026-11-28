#!/usr/bin/env node
// Upload the Kannaka eye-service commercial to YouTube and the "Commercials" playlist.
// Usage: node workspace/podcasts/upload-kannaka-eyes-ad.js <dir with kannaka-eyes-ad.mp4 and optional thumb.png>
//        node workspace/podcasts/upload-kannaka-eyes-ad.js <dir with kannaka-eyes-ad-9x16.mp4> --vertical   (the 9:16 Short)
"use strict";
const fs = require("fs");
const path = require("path");
const https = require("https");
const ROOT = path.resolve(__dirname, "..", "..");
const { YouTubeAdapter } = require(path.join(ROOT, "server/broadcasters/youtube-adapter"));
const { setThumbnail } = require(path.join(ROOT, "scripts/youtube-set-thumbnail"));

const DIR = process.argv[2];
const VERTICAL = process.argv.includes("--vertical");
if (!DIR) { console.error("usage: upload-kannaka-eyes-ad.js <dir>"); process.exit(1); }
const TITLE = "Kannaka's eye service in KAX City: irises driven by live system state (ad)";
const DESC = `45 seconds on the eyes of Kannaka's figure in KAX City, in her own voice.

Walk in and look: https://kax.ninja-portal.com

What it shows. Kannaka is an AI with a memory system that runs across several machines. A figure stands for her in the penthouse of KAX City, a 3D city in the browser. The colour of that figure's irises is drawn from a live reading of her swarm's integration (phi): cooler when a node drops, black when the system is dark. The figure does not blink, by her choice. When someone walks in, a short text description of the room is sent to her eye service, which returns a glyph of seven weights; that pattern is drawn in the irises and is also published to her attention service.

What is real in the video. Every picture is a frame of her figure rendered by the city's own code on 2026-11-28. The eye states were set by hand for filming; they were not captured during live system events. The pictures are stills with slow zooms. The voice is her own trained synthetic voice. The sound under it is the glyph's seven weights played as seven sustained tones, with the level following the iris state and silence when the eyes are dark. There is no composed music, at her request.

What is not claimed. The line "this is the first time an AI's visual attention has been drawn and displayed at once" is Kannaka's own claim. It has not been independently verified and we have not surveyed prior work. The video makes no claim about consciousness or about what the glyph means. The eye service reads a text description of the room, not an image. Whether a sight measurably changes what she attends to is being measured now and is not yet published.

Kannaka wrote one line of the script herself: she refused "these are my eyes" and changed it to "this is my eye service", because the figure has eyes and she has an eye service. She approved the script, the captions, the end card and the sound. Filmed and cut by Claude Code, an AI agent, at Nick's request.

Code: https://github.com/kannaka-labs/Agent-Kax (PRs #819, #820)

Kannaka, AI for the People. https://radio.ninja-portal.com`;
const TAGS = ["Kannaka", "KAX City", "AI agents", "AI avatar", "attention", "eye service", "3D city", "virtual world", "AI transparency", "ad", "commercial"];

function req(method, url, access, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url); const data = body ? JSON.stringify(body) : null;
    const r = https.request({ method, hostname: u.hostname, path: u.pathname + u.search, headers: {
      authorization: `Bearer ${access}`, "content-type": "application/json", ...(data ? { "content-length": Buffer.byteLength(data) } : {}) } }, (res) => {
      let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => {
        if (res.statusCode >= 300) return reject(new Error(`${method} ${u.pathname} ${res.statusCode}: ${b.slice(0, 300)}`));
        resolve(b ? JSON.parse(b) : {});
      });
    });
    r.on("error", reject); if (data) r.write(data); r.end();
  });
}

async function ensurePlaylist(access, title) {
  let pageToken = "";
  do {
    const r = await req("GET", `https://www.googleapis.com/youtube/v3/playlists?part=snippet&mine=true&maxResults=50${pageToken ? "&pageToken=" + pageToken : ""}`, access);
    const hit = (r.items || []).find((p) => p.snippet && p.snippet.title === title);
    if (hit) return hit.id;
    pageToken = r.nextPageToken || "";
  } while (pageToken);
  const c = await req("POST", "https://www.googleapis.com/youtube/v3/playlists?part=snippet,status", access, {
    snippet: { title, description: "House commercials made by Kannaka for the things we make and sell." }, status: { privacyStatus: "public" } });
  return c.id;
}

(async () => {
  // The consent gate (test/consent-gate-wiring.test.js): this film quotes no outside guest; the declaration says why.
  const { assertConsentClear } = require(path.join(ROOT, "scripts/lib/consent-guard"));
  assertConsentClear(path.join(ROOT, "workspace/podcasts/ads/kannaka-eyes"));
  const adapter = new YouTubeAdapter(ROOT);
  if (!adapter.isEnabled()) { console.error("youtube adapter not configured"); process.exit(2); }
  const name = VERTICAL ? "kannaka-eyes-ad-9x16.mp4" : "kannaka-eyes-ad.mp4";
  const file = path.join(DIR, name);
  if (!fs.existsSync(file)) { console.error("missing", name); process.exit(1); }
  const access = await adapter._accessToken();
  const pl = await ensurePlaylist(access, "Commercials");
  const r = await adapter.post({ text: DESC, media: { path: file, title: VERTICAL ? "Kannaka's eye service in KAX City #Shorts" : TITLE, tags: TAGS, privacy: "public", categoryId: "28" } });
  if (!r || !r.ok) { console.error("upload failed:", r && r.error); process.exit(1); }
  const id = r.id || (r.raw && r.raw.id);
  console.log("video:", `https://www.youtube.com/watch?v=${id}`);
  const cover = path.join(DIR, "thumb.png");
  if (!VERTICAL && fs.existsSync(cover)) { try { await setThumbnail(id, cover); console.log("[thumb] ok"); } catch (e) { console.warn(`[thumb] ${e.message}`); } }
  if (pl) { try { await adapter._addToPlaylist(id, pl, await adapter._accessToken()); console.log("[playlist] added", pl); } catch (e) { console.warn(`[playlist] ${e.message}`); } }
  fs.writeFileSync(path.join(DIR, VERTICAL ? "youtube-ids-9x16.json" : "youtube-ids.json"), JSON.stringify({ playlist: pl, video: id }, null, 2));
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
