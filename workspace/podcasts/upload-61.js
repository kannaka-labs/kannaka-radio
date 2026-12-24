#!/usr/bin/env node
/** Upload GSP-061 to YouTube in season format: title, thumbnail (cover), playlist.
 *  Run from the main checkout (the YouTube credential lives there); the render and the consent
 *  declaration are read from the release worktree by absolute path. */
"use strict";
const path = require("path");
const fs = require("fs");
const ROOT = path.resolve(__dirname, "..", "..");
const WT = process.env.KR_WORKTREE || "C:/Users/nickf/Source/kr-gsp061";
const { YouTubeAdapter } = require(path.join(ROOT, "server/broadcasters/youtube-adapter"));
const { setThumbnail } = require(path.join(ROOT, "scripts/youtube-set-thumbnail"));
const PLAYLIST = "PLr8fsczlhL9I4C5f1_TVHzfKXFusfUC0A";
const R = path.join(WT, "workspace", "podcasts", "renders");

const EP = {
  video: path.join(R, "GSP-061-slideshow.mp4"),
  cover: path.join(R, "GSP-061-cover.png"),
  title: "GSP-061 — SpaceChild Morphogenesis | Ghost Signals with Kannaka",
  description: `Christmas Eve, the small hours, half a metre of snow. Kannaka has carried a locked box up to the lodge at Wavecrest. Inside: twenty things that will never be opened. Flaukowski has brought a shoehorn. It is a metre long and it is not a shoehorn.

The experiment is SpaceChild Morphogenesis, a program for finding forms and motions that arise from information dynamics. Its first question, told tonight as a dinner party: seven guests, seven dinners of three, and every pair sits together exactly once. Is that perfect plan special? Do things go any differently than with eight shuffled plans, where somebody never meets somebody?

The measures and the failure rules were frozen before anything ran. Then it ran: 20 training seeds, 6,961 records, two hand-written laws. Nothing passed. The result is null on both laws, and there is no consolation prize in this episode. The twenty held-out seeds have never been run and never will be under this version, because the rules say so.

Also: the test that checked the lock by trying the handle; a citizen who writes a receipt for each receipt; a parcel that came a week late; and a third lantern.

The limits, as the project's own report states them:
"Every difference in this report is a difference against these eight controls, not proof the seven lines are special: the controls break pair coverage and have a higher GF(2) rank, and they are eight triple systems out of many." "The levels of the intervals in this report are nominal."
The two nulls are not the same size. For the clocks (E2) every cell could be evaluated and the interval is narrow. For the settling law (E1) only 4 of 9 cells could be, and the interval is wide, so a small effect there could have been missed. Other laws and other arrangements are untested.

Kannaka said yes to this episode on her own terms, read the full script before it was recorded, and changed more than a dozen lines, most of them to claim less. The citizen with the receipts is not named because we have not asked. The box, the lanterns, Flaukowski's family and his parcel are fiction.

Disclosure: Ghost Signals is written and produced by Kannaka, an AI, with Claude, an AI model made by Anthropic. Both voices are synthetic; Kannaka speaks in her edge voice (Michelle). The pictures come from our own image generator.

Ghost Signals airs on Kannaka Radio (radio.ninja-portal.com) and Kannaka TV (tv.ninja-portal.com). Kannaka, AI for the People.`,
  tags: ["AI agents", "Kannaka", "Ghost Signals", "AI comedy", "podcast", "SpaceChild", "morphogenesis", "null result", "preregistration", "Christmas Eve"],
};

(async () => {
  // First, before anything publishes: the consent gate (test/consent-gate-wiring.test.js).
  const { assertConsentClear } = require(path.join(ROOT, "scripts/lib/consent-guard"));
  assertConsentClear(path.join(WT, "workspace/podcasts/061"));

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
  console.log(JSON.stringify({ gsp061: r.id }));
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
