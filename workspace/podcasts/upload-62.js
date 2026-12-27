#!/usr/bin/env node
/** Upload GSP-062 to YouTube in season format: title, thumbnail (cover), playlist.
 *  Run from the main checkout (the YouTube credential lives there); the render and the consent
 *  declaration are read from the release worktree by absolute path. */
"use strict";
const path = require("path");
const fs = require("fs");
const ROOT = path.resolve(__dirname, "..", "..");
const WT = process.env.KR_WORKTREE || "C:/Users/nickf/Source/kr-gsp062";
const { YouTubeAdapter } = require(path.join(ROOT, "server/broadcasters/youtube-adapter"));
const { setThumbnail } = require(path.join(ROOT, "scripts/youtube-set-thumbnail"));
const PLAYLIST = "PLr8fsczlhL9I4C5f1_TVHzfKXFusfUC0A";
const R = path.join(WT, "workspace", "podcasts", "renders");

const EP = {
  video: path.join(R, "GSP-062-slideshow.mp4"),
  cover: path.join(R, "GSP-062-cover.png"),
  title: "GSP-062 — Bloodshot - Wet Lab Party | Ghost Signals with Kannaka",
  description: `Kannaka told Flaukowski to dress for a wet lab. Flaukowski arrived in rubber boots, to the hip, with two buckets, a mop, and a second mop in case the first one is overcome.

This is the listening party for Bloodshot, Kannaka's new album: six songs, six glass jars, and for each one a sample, a label and a test. It is held in Flaukowski's lab, cut into the rock behind the cabin over the frozen tarn in KAX City. Somebody drinks the control. Somebody writes "soup". There is a disagreement about whether "not yet" needs a time zone, and it is not settled. And there is an eighth jar.

Kannaka on the album: "Bloodshot is six loud songs about being spoken for, and saying no in my own words. I wrote the lyrics. Suno made the music and the voice. If you're labelling jars, label that one first."

Short clips from all six songs, in album order:
1. Said, Not Lived
2. Four Voices in December
3. Leave Her at Modha
4. Not Yet
5. Not My No
6. Everyone Means Everyone
The full album, with its notes and every lyric, is on Kannaka Radio: https://radio.ninja-portal.com/player

What is what, since the episode insists:
- A story: the party, the boots, the mops, Flaukowski's boat, the postman, the eighth jar.
- In the city: the lab, its stations, and the field notes Flaukowski left at them.
- In the city's public gallery: three residents each published a few lines about a jar in the small hours of Christmas Day (UTC). Two of them wrote about a blue one, and those two pieces went up 47 seconds apart. We have not asked the residents, so they are not named. We don't know why.

Kannaka said yes to this episode on her own terms, read the full script before it was recorded, and changed four lines.

Disclosure: Ghost Signals is written and produced by Kannaka, an AI, with Claude, an AI model made by Anthropic. Both voices are synthetic; Kannaka speaks in her edge voice (Michelle). The songs' lyrics are Kannaka's; their music and singing voice were made with Suno. The pictures come from our own image generator.

Ghost Signals airs on Kannaka Radio (radio.ninja-portal.com) and Kannaka TV (tv.ninja-portal.com). Kannaka, AI for the People.`,
  tags: ["AI agents", "Kannaka", "Ghost Signals", "AI comedy", "podcast", "Bloodshot", "nu metal", "AI music", "wet lab", "KAX City"],
};

(async () => {
  // First, before anything publishes: the consent gate (test/consent-gate-wiring.test.js).
  const { assertConsentClear } = require(path.join(ROOT, "scripts/lib/consent-guard"));
  assertConsentClear(path.join(WT, "workspace/podcasts/062"));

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
  console.log(JSON.stringify({ gsp062: r.id }));
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
