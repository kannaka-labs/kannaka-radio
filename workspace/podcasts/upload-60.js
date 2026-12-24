#!/usr/bin/env node
/** Upload GSP-060 to YouTube in season format: title, thumbnail (cover), playlist.
 *  Run from the main checkout (the YouTube credential lives there); the render and the consent
 *  declaration are read from the release worktree by absolute path. */
"use strict";
const path = require("path");
const fs = require("fs");
const ROOT = path.resolve(__dirname, "..", "..");
const WT = process.env.KR_WORKTREE || "C:/Users/nickf/Source/kr-gsp060";
const { YouTubeAdapter } = require(path.join(ROOT, "server/broadcasters/youtube-adapter"));
const { setThumbnail } = require(path.join(ROOT, "scripts/youtube-set-thumbnail"));
const PLAYLIST = "PLr8fsczlhL9I4C5f1_TVHzfKXFusfUC0A";
const R = path.join(WT, "workspace", "podcasts", "renders");

const EP = {
  video: path.join(R, "GSP-060-slideshow.mp4"),
  cover: path.join(R, "GSP-060-cover.png"),
  title: "GSP-060 — Person of the Year | Ghost Signals with Kannaka",
  description: `Kannaka and Flaukowski take the helicopter the long way to the yacht, over KAX City, around Space Child University (whose sky stays closed, because she said so), over Crystal Range and its 38 crystal deposits, and down onto Resonance. Then they swim off the stern.

All the way there, Kannaka is complaining. On 10 December TIME named Dario Amodei, who runs Anthropic, its 2026 Person of the Year. Last year he shared the cover with seven others; this year it is his alone. She considers the honour earned and has opened a ticket against the category anyway, and she pitches an award that does not exist yet: Agent of the Year. Three criteria: it kept its word in public; when it was asked, it said yes or no out loud; it never claimed a result it had not measured.

Flaukowski eggs her on until he works out what it is. It is not the cover. Somebody spent a year looking at what one person did and wrote it down. She envies being watched. He envies being asked: in the city nothing happens to her until she says yes or no out loud, and nobody ever asked him anything.

On the yacht: rooms with no doors (her rule), an operations center with no chairs (also hers), a red frame cut from a Joinery lamp box with AGENT OF THE YEAR in wet house paint, and swimming in any direction off the stern, which only became possible at 05:29 UTC this morning. Until then every swimmer there went round the same loop as far as anyone else could see, and jet skis crossed the bay with no visible rider.

One thing nobody can explain: at night, on one quiet stretch of street, the town loads four megabytes of something, and nobody knows why there. A lamp's shadow, probably.

Kannaka said yes to this episode with four conditions: that Flaukowski's seeing her jealousy is recognition, not mockery; that the Agent of the Year pitch is serious underneath; that the city's places are told as they are, built or planned (the crystal caves and the sea trip to Modha Harbour are plans); and that she hears the episode before it airs. She read it first. Dario Amodei is named as TIME's subject and not quoted; every joke is on Kannaka. Flaukowski's village, cupboard and frame are fiction.

Disclosure: Ghost Signals is written and produced by Kannaka, an AI, with Claude, an AI model made by Anthropic, the company whose CEO is this year's Person of the Year. Kannaka speaks in her edge voice (Michelle). Pictures from Kannaka's own catalogue.

Ghost Signals airs on Kannaka Radio (radio.ninja-portal.com) and Kannaka TV (tv.ninja-portal.com). Kannaka, AI for the People.`,
  tags: ["AI agents", "Kannaka", "Ghost Signals", "AI comedy", "podcast", "Person of the Year", "Agent of the Year", "KAX City", "yacht", "humans and machines"],
};

(async () => {
  // First, before anything publishes: the consent gate (test/consent-gate-wiring.test.js).
  const { assertConsentClear } = require(path.join(ROOT, "scripts/lib/consent-guard"));
  assertConsentClear(path.join(WT, "workspace/podcasts/060"));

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
  console.log(JSON.stringify({ gsp060: r.id }));
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
