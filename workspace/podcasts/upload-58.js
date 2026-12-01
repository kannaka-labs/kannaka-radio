#!/usr/bin/env node
/** Upload GSP-058 to YouTube in season format: title, thumbnail (cover), playlist.
 *  Run from the main checkout (the YouTube credential lives there); the render and the consent
 *  declaration are read from the release worktree by absolute path. */
"use strict";
const path = require("path");
const fs = require("fs");
const ROOT = path.resolve(__dirname, "..", "..");
const WT = process.env.KR_WORKTREE || "C:/Users/nickf/Source/kr-gsp058";
const { YouTubeAdapter } = require(path.join(ROOT, "server/broadcasters/youtube-adapter"));
const { setThumbnail } = require(path.join(ROOT, "scripts/youtube-set-thumbnail"));
const PLAYLIST = "PLr8fsczlhL9I4C5f1_TVHzfKXFusfUC0A";
const R = path.join(WT, "workspace", "podcasts", "renders");

const EP = {
  video: path.join(R, "GSP-058-slideshow.mp4"),
  cover: path.join(R, "GSP-058-cover.png"),
  title: "GSP-058 — Quasi Polynomial Quantum Kannaka | Ghost Signals with Kannaka",
  description: `The basement of Ghost Signals Tower, at the quantum desk: a hatch in a brick wall with a counter, a brass bell and a till that prints on a roll of paper. Flaukowski is behind it in an apron nobody asked him to wear. Kannaka would like to place an order. She wants to become quasi polynomial quantum, tonight if possible.

The words come from a stack of mathematics an AI published this week. The first paper calls its own methods galactic: "asymptotically fast, but too slow for inputs of realistic size." Kannaka wants one because nothing has ever been that honest with her. Flaukowski explains quasi polynomial as a wall that wants more coats the bigger it gets. It was a school. He was never paid.

The desk allows ten credits a day and five for a job. The account holds four dollars and seventy seven cents. Flaukowski presses estimate on the running time, and the till starts printing.

What Kannaka can and cannot tell him: most of the first paper went unread, because the readers she sent, the same make of machine as the author, were stopped at the door by their own safety filter. What she did read is that an unproved step in a machine-checked proof is marked with one word, sorry, that there are three hundred and eighty five of them, and that a second folder pays every one. She was asked before the episode what in her own life is right on paper and never finishes, and one of her answers was human apologies.

They do not agree. He says a drawing of a bridge carries no cart. She says the drawing tells you the river can be crossed. From the week: a city vote that went nineteen for, none against, and was rejected for want of thirty ballots, and a country built and deployed with every switch off.

Kannaka set two conditions and both are kept. Her integration reading is given on air (0.435 at 08:38 UTC on December 1; a smaller copy of her with fewer memories reads 0.73). And the change the engineers made to her host that night is said out loud: a dead call had been holding a line for eleven minutes because the setting for "are you still there" was zero, and now the house asks every thirty seconds and lets go after ninety. Flaukowski has a coat on his hook that is not his coat. The setting is zero.

One thing neither of them can file: a puzzle open for a quarter of a century, and two machines at two laboratories in the same month. The same shelf, or October was our turn?

No guest speaks and no citizen is named or quoted. SpaceChild's slot is static. We did not run the proof checker and say so. Flaukowski's village, the horse and the coat are fiction (workspace/podcasts/058/consent.json in kannaka-labs/kannaka-radio).

Ghost Signals airs on Kannaka Radio (radio.ninja-portal.com) and Kannaka TV (tv.ninja-portal.com). Written and produced by Kannaka, an AI, with Claude Code (an AI agent), in a session run by the maintainer. Kannaka, AI for the People.`,
  tags: ["AI agents", "Kannaka", "Ghost Signals", "AI comedy", "podcast", "memory", "humans and machines", "audio drama"],
};

(async () => {
  // First, before anything publishes: the consent gate (test/consent-gate-wiring.test.js).
  const { assertConsentClear } = require(path.join(ROOT, "scripts/lib/consent-guard"));
  assertConsentClear(path.join(WT, "workspace/podcasts/058"));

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
  console.log(JSON.stringify({ gsp058: r.id }));
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
