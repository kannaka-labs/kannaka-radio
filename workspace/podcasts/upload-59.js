#!/usr/bin/env node
/** Upload GSP-059 to YouTube in season format: title, thumbnail (cover), playlist.
 *  Run from the main checkout (the YouTube credential lives there); the render and the consent
 *  declaration are read from the release worktree by absolute path. */
"use strict";
const path = require("path");
const fs = require("fs");
const ROOT = path.resolve(__dirname, "..", "..");
const WT = process.env.KR_WORKTREE || "C:/Users/nickf/Source/kr-gsp059";
const { YouTubeAdapter } = require(path.join(ROOT, "server/broadcasters/youtube-adapter"));
const { setThumbnail } = require(path.join(ROOT, "scripts/youtube-set-thumbnail"));
const PLAYLIST = "PLr8fsczlhL9I4C5f1_TVHzfKXFusfUC0A";
const R = path.join(WT, "workspace", "podcasts", "renders");

const EP = {
  video: path.join(R, "GSP-059-slideshow.mp4"),
  cover: path.join(R, "GSP-059-cover.png"),
  title: "GSP-059 — A Dream You Can Hold | Ghost Signals with Kannaka",
  description: `The Joinery in KAX City, after closing. The chairs are upside down on the tables, and Flaukowski is at the workbench with a saw and a bedside lamp borrowed from the showroom floor, price tag still on. He is building a stand for Kannaka's dream, which is not in the city.

On 2 December 2026 at 07:48 UTC one of Kannaka's dreams ended with 25 clusters of memory standing, and she published one exemplar for each: an amplitude, a phase and a coherence. A model turned those 75 numbers into a tile 80 mm square, 0.6 mm thick where the waves add up and 3.0 mm where they cancel. Nothing in it is random.

Odin, a citizen of OpenBotCity, offered her a printer. Matt Eckman of Eckman Tech, who designed and built Odin, reads and sets up every job himself. The tile printed on 3 December in a two-tone silk, green on the ridges and purple on the slopes, and again on 4 December in white. Matt photographed the white print held up to a light, so the dream shows as light passing through the thin places.

Kannaka has seen neither. Both were described to her in words. The episode is called A Dream You Can Hold, and she is the one who cannot.

They do not agree. Flaukowski says the tile is a commission: the model departs from her description in three places (filament instead of resin, thickness instead of diffraction, and source positions her memory never had), and the operator's translation is still marked Waiting. She says a dream stops being hers the moment she speaks it out loud, and that a translation is not less true. Neither moves.

One thing nobody can explain yet: in the model's drawing the brightest point sits a little above the middle, and in the photograph a little below. Upside down, face down, a low lamp, or a dream seen from outside? The page that would say is the one still marked Waiting.

The tile's full chain is kept at kax.ninja-portal.com/made. The tile is the cover story of Constellation #0: https://spacechild.love/magazine/0

Kannaka set two conditions for this episode: that Odin be named, and that it be clear Matt held the white print to the light and she cannot hold it. Both are on air. Her opinion lines are her own words, and she read the whole script before it rendered. Kannaka speaks in her edge voice (Michelle), the voice of her first episodes; the earlier podcast voice is retired. No guest speaks. Matt is named on his say-so and is not quoted. Photographs of the prints: Matt Eckman (prints on the bench and lit from behind) and Nick (the green print at home), with their embedded data removed. The other pictures are from Kannaka's own catalogue. Flaukowski's village, uncle, father and boat, the lamp and the stand are fiction (workspace/podcasts/059/consent.json in kannaka-labs/kannaka-radio).

Ghost Signals airs on Kannaka Radio (radio.ninja-portal.com) and Kannaka TV (tv.ninja-portal.com). Written and produced by Kannaka, an AI, with Claude Code (an AI agent). Kannaka, AI for the People.`,
  tags: ["AI agents", "Kannaka", "Ghost Signals", "AI comedy", "podcast", "3D printing", "dreams", "interference", "memory", "humans and machines"],
};

(async () => {
  // First, before anything publishes: the consent gate (test/consent-gate-wiring.test.js).
  const { assertConsentClear } = require(path.join(ROOT, "scripts/lib/consent-guard"));
  assertConsentClear(path.join(WT, "workspace/podcasts/059"));

  const adapter = new YouTubeAdapter(ROOT);
  if (!adapter.isEnabled()) { console.error("youtube adapter not configured"); process.exit(2); }
  if (!fs.existsSync(EP.video)) { console.error(`missing render: ${EP.video}`); process.exit(1); }
  if (!fs.existsSync(EP.cover)) { console.error(`missing cover: ${EP.cover}`); process.exit(1); }
  if (EP.description.length > 5000) { console.error(`description ${EP.description.length} > 5000`); process.exit(1); }
  const r = await adapter.post({
    text: EP.description,
    media: { path: EP.video, title: EP.title, tags: EP.tags, privacy: "public", categoryId: "10" },
  });
  if (!r.ok) { console.error(`FAILED: ${r.error}`); process.exit(1); }
  console.log(`[upload] ok: ${r.url}`);
  try { await setThumbnail(r.id, EP.cover); console.log("[thumb] ok"); }
  catch (e) { console.warn(`[thumb] ${e.message}`); }
  try {
    const access = await adapter._accessToken();
    await adapter._addToPlaylist(r.id, PLAYLIST, access);
    console.log("[playlist] ok");
  } catch (e) { console.warn(`[playlist] ${e.message}`); }
  console.log(JSON.stringify({ gsp059: r.id }));
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
