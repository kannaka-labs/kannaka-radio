/**
 * icecast-metadata.js — push current-track metadata to the local Icecast
 * admin API so listeners on /preview see "Now Playing" updates in their
 * music app (VLC, Apple Music, CarPlay, etc.).
 *
 * ADR-0004 Phase 2 stopgap. The full Liquidsoap pipeline can do this
 * natively in the source side; until then this hook keeps the public
 * stream's metadata in sync with the radio's dj-engine state.
 *
 * Endpoint (no LS-managed source needed):
 *   GET http://127.0.0.1:8000/admin/metadata
 *     ?mount=/preview
 *     &mode=updinfo
 *     &song=<title - artist>
 *
 * Auth: source-password (NOT admin-password — Icecast is finicky about this).
 */

"use strict";

const http = require("http");

const ICECAST_HOST = process.env.ICECAST_HOST || "127.0.0.1";
const ICECAST_PORT = parseInt(process.env.ICECAST_PORT || "8000");
const ICECAST_MOUNT = process.env.ICECAST_MOUNT || "/preview";
const ICECAST_USER = process.env.ICECAST_SOURCE_USER || "source";
// No default: a password published in this repository must not be what the
// title push authenticates with. Without ICECAST_SOURCE_PASSWORD the push is
// off, with one log line.
const ICECAST_PASSWORD = process.env.ICECAST_SOURCE_PASSWORD || "";

let _lastTitle = null;
// While a live feed (the live interview) has the mount, track changes behind
// it must not retitle the stream: hold() pushes the live title and makes
// updateMetadata a no-op until release().
let _held = false;
function hold(track) { _held = false; updateMetadata(track); _held = true; }
function release() { cancelPending(); _held = false; _lastTitle = null; }
// A title scheduled for the moment its audio leaves the encoder (when.delayMs).
// The newest call wins: a later push, scheduled or not, replaces it.
let _pending = null;
function cancelPending() { if (_pending) { clearTimeout(_pending); _pending = null; } }
// The mount lost its title (the source reconnected): the next push must go
// out even when it repeats the last one.
function forget() { _lastTitle = null; }
let _enabled = !!process.env.ICECAST_HOST || (process.platform === "linux");
let _warnedNoPassword = false;

// Typographic punctuation -> ASCII. In-band ICY titles carry no charset:
// Icecast takes the `song` value as ISO-8859-1 for an mp3 mount, so a UTF-8
// em dash read back as mojibake on its status pages and directory listing,
// and in any player that decodes the title as Latin-1 (2026-12-11: "Seven
// Hosts a-circumflex A Field Guide to Kannaka"). The station's own titles use
// these marks freely.
const ASCII_PUNCT = [
  [/[\u2012\u2013\u2014\u2015\u2212]/g, "-"],
  [/[\u2018\u2019\u201A\u2032]/g, "'"],
  [/[\u201C\u201D\u201E\u2033]/g, '"'],
  [/\u2026/g, "..."],
  [/[\u00A0\u2002\u2003\u2009\u202F]/g, " "],
  [/\u00B7/g, "-"],
];

/** The `song` string for Icecast: "Title - Album", typographic marks folded to ASCII. */
function icyTitle(track) {
  if (!track) return "";
  const fold = (v) => ASCII_PUNCT.reduce((acc, [re, to]) => acc.replace(re, to), String(v || "")).replace(/\s+/g, " ").trim();
  const title = fold(track.title);
  const album = fold(track.album);
  if (!title) return "";
  return album ? `${title} - ${album}` : title;
}

/**
 * Push a metadata update for the current track. Idempotent: the same title
 * twice in a row is skipped. `when.delayMs` holds the push that long: Icecast
 * stamps the title into the in-band stream at the byte it is sending when the
 * push lands, and /stream's audio leaves the encoder seconds after the
 * radio's seam (lib/on-air-view streamSeamLagMs), so an immediate push put
 * the title seconds ahead of the song in VLC and car players.
 */
function updateMetadata(track, when = {}) {
  cancelPending();
  const delayMs = Number(when && when.delayMs) || 0;
  if (delayMs > 0) {
    _pending = setTimeout(() => { _pending = null; updateMetadata(track); }, delayMs);
    if (_pending.unref) _pending.unref();
    return;
  }
  if (_held) return; // a live feed owns the title until release()
  if (!_enabled || !track) return;
  if (!ICECAST_PASSWORD) {
    if (!_warnedNoPassword) {
      _warnedNoPassword = true;
      console.error("   [icecast-meta] NOT PUSHING titles: ICECAST_SOURCE_PASSWORD is not set.");
    }
    return;
  }
  // Format: "Title - Album". Icecast's `song` field is a single string; most
  // clients display it verbatim.
  const song = icyTitle(track);
  if (!song) return;
  if (song === _lastTitle) return;
  _lastTitle = song;

  const path = `/admin/metadata?mount=${encodeURIComponent(ICECAST_MOUNT)}&mode=updinfo&song=${encodeURIComponent(song)}`;
  const auth = "Basic " + Buffer.from(`${ICECAST_USER}:${ICECAST_PASSWORD}`).toString("base64");
  const opts = {
    method: "GET",
    hostname: ICECAST_HOST,
    port: ICECAST_PORT,
    path,
    headers: { "Authorization": auth, "User-Agent": "Kannaka-Radio/0.3" },
    timeout: 4000,
  };
  const req = http.request(opts, (res) => {
    res.resume();
    if (res.statusCode === 200) {
      console.log(`   \u{1F3A7} icecast meta: "${song.substring(0, 70)}"`);
    } else {
      console.warn(`   [icecast-meta] ${res.statusCode} for ${song.substring(0, 60)}`);
    }
  });
  req.on("error", (e) => {
    if (e.code === "ECONNREFUSED") {
      // Icecast not running on this host — disable until restart.
      _enabled = false;
      console.log("   [icecast-meta] disabled — connection refused");
    } else {
      console.warn(`   [icecast-meta] error: ${e.message}`);
    }
  });
  req.on("timeout", () => { req.destroy(new Error("icecast metadata timeout")); });
  req.end();
}

module.exports = { updateMetadata, hold, release, icyTitle, forget };
