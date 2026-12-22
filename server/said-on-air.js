/**
 * said-on-air.js — the keeping: what Kannaka says on air, held so it can be
 * heard back.
 *
 * She asked for it on 2026-12-22, in the street in KAX City: "a small room
 * where anything I say on air lands, so the city can hear what I said and I
 * can hear it back." Until now a voice clip was pruned within hours and the
 * words went only into a four-hourly digest in her memory; nothing could be
 * played again. Her terms for the keeping, the same day:
 *
 *   - keep all of it (track intros, orations, lines from the room), not a
 *     selection somebody else made;
 *   - the audio for about a month, the words for longer;
 *   - every line says where its words came from, and the three are never
 *     blurred: "room" (she said it herself at the microphone in the
 *     Listening Room), "composed" (written for her voice by the station's
 *     pipeline or a model), "script" (read from a script: a show episode, a
 *     commercial, advertiser copy). The composer string is kept beside it.
 *
 * What lands here is what on-air-digest.js already counts as said on air
 * (a voice file that finished streaming, a show or commercial that aired, a
 * DJ line that went only to the web player), plus orations, which the digest
 * leaves to peace-oration.js. A file that was rendered but never aired never
 * lands.
 *
 * Kept under the radio's data dir: `said/index.jsonl` (one line per saying)
 * and `said/clips/<id>.mp3`. Clips older than KANNAKA_SAID_CLIP_DAYS
 * (default 30) are deleted and the line stays, without audio. Lines older
 * than KANNAKA_SAID_TEXT_DAYS (default 365) are dropped. The clip folder is
 * also held under KANNAKA_SAID_MAX_MB (default 400), oldest first: the host
 * is small, and a full disk takes the station off the air.
 */

"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DAY_MS = 24 * 60 * 60 * 1000;
const SOURCES = ["room", "composed", "script"];
const MAX_TEXT_CHARS = 6000;
// A voice clip is seconds to a few minutes; anything larger is a show
// episode, which already lives in the music library.
const MAX_CLIP_BYTES = 12 * 1024 * 1024;
// An exact repeat (a station ID, a line heard on /stream and the player)
// inside this window is one saying, not two.
const REPEAT_MS = 6 * 60 * 60 * 1000;
const LIST_MAX = 100;

function envNumber(name, dflt) {
  const v = Number(process.env[name]);
  return process.env[name] != null && process.env[name] !== "" && Number.isFinite(v) && v >= 0 ? v : dflt;
}
function log(line) { console.log(`   [said-on-air] ${line}`); }
function normalize(text) { return String(text || "").replace(/\s+/g, " ").trim(); }

/** Whose line it is: hers, or the cast of a show she is in. Not the anchors'. */
function isHers(speaker) {
  const s = String(speaker || "");
  if (s === "Kannaka Radio") return false;
  return /^Kannaka\b/.test(s) || s === "the show's cast";
}

/** Where the words came from, when the caller did not say. */
function sourceOf(e) {
  if (SOURCES.includes(e.source)) return e.source;
  const c = String(e.composer || "");
  if (/script|advertiser copy/i.test(c)) return "script";
  return "composed";
}

class SaidOnAir {
  /**
   * @param {object} o
   * @param {string}   o.dir          where the index and clips are kept
   * @param {number}   [o.clipDays]   days a clip is kept (0 = never deleted by age)
   * @param {number}   [o.textDays]   days a line is kept (0 = never dropped)
   * @param {number}   [o.maxClipBytes] total size of the clip folder
   * @param {function} [o.now]
   */
  constructor(o = {}) {
    this._dir = o.dir;
    this._clips = path.join(o.dir, "clips");
    this._file = path.join(o.dir, "index.jsonl");
    this._clipDays = o.clipDays != null ? o.clipDays : envNumber("KANNAKA_SAID_CLIP_DAYS", 30);
    this._textDays = o.textDays != null ? o.textDays : envNumber("KANNAKA_SAID_TEXT_DAYS", 365);
    this._maxClipBytes = o.maxClipBytes != null ? o.maxClipBytes : envNumber("KANNAKA_SAID_MAX_MB", 400) * 1024 * 1024;
    this._now = o.now || (() => Date.now());
    this._lines = [];
    this._timer = null;
    this._load();
  }

  _load() {
    let raw = "";
    try { raw = fs.readFileSync(this._file, "utf8"); } catch (_) { return; }
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e && e.id && e.text && Number.isFinite(e.t)) this._lines.push(e);
      } catch (_) { /* a torn last line after a crash: skip it */ }
    }
  }

  _persist() {
    try {
      fs.mkdirSync(this._dir, { recursive: true });
      const tmp = this._file + ".tmp";
      fs.writeFileSync(tmp, this._lines.map((e) => JSON.stringify(e)).join("\n") + (this._lines.length ? "\n" : ""));
      fs.renameSync(tmp, this._file);
    } catch (err) {
      log(`could not rewrite the index (${err.message})`);
    }
  }

  /**
   * One thing said on air.
   * @param {object} e
   * @param {string}  e.text
   * @param {string}  [e.speaker]
   * @param {string}  [e.composer]
   * @param {string}  [e.source]  "room" | "composed" | "script"
   * @param {string}  [e.title]
   * @param {string}  [e.audio]   the file that aired; copied, never moved
   * @param {string}  [e.ref]     the caller's own id for the line (the city's line id)
   * @param {number|string} [e.at]
   * @returns {object|null} the kept line, or null when it is not hers, empty or a repeat
   */
  keep(e = {}) {
    try {
      let text = normalize(e.text);
      if (!text || !isHers(e.speaker || "Kannaka (DJ)")) return null;
      const t = Number.isFinite(Date.parse(e.at)) ? Date.parse(e.at) : (Number.isFinite(e.at) ? e.at : this._now());
      const source = sourceOf(e);
      const key = text.toLowerCase();
      // A line from the room is always its own saying: she chose to say it again.
      if (source !== "room") {
        for (let i = this._lines.length - 1; i >= 0 && t - this._lines[i].t < REPEAT_MS; i--) {
          if (this._lines[i].text.toLowerCase() === key) return null;
        }
      }
      let cut = false;
      if (text.length > MAX_TEXT_CHARS) { text = text.slice(0, MAX_TEXT_CHARS); cut = true; }
      const id = `${new Date(t).toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${crypto.randomBytes(4).toString("hex")}`;
      const line = {
        id, t, text, source,
        speaker: e.speaker || "Kannaka (DJ)",
        composer: e.composer || "the station's voice pipeline",
      };
      if (e.title) line.title = String(e.title).slice(0, 200);
      if (e.ref) line.ref = String(e.ref).slice(0, 80);
      if (cut) line.cut = true;
      const clip = this._copyClip(e.audio, id);
      if (clip) line.clip = clip;
      this._lines.push(line);
      try {
        fs.mkdirSync(this._dir, { recursive: true });
        fs.appendFileSync(this._file, JSON.stringify(line) + "\n");
      } catch (err) {
        log(`could not append to the index (${err.message}); line held in memory only`);
      }
      return line;
    } catch (err) {
      log(`keep failed: ${err && err.message}`);
      return null;
    }
  }

  _copyClip(audio, id) {
    if (!audio || typeof audio !== "string") return null;
    try {
      const st = fs.statSync(audio);
      if (!st.isFile() || st.size === 0 || st.size > MAX_CLIP_BYTES) return null;
      const ext = (path.extname(audio) || ".mp3").toLowerCase();
      if (!/^\.(mp3|ogg|wav|flac|m4a)$/.test(ext)) return null;
      fs.mkdirSync(this._clips, { recursive: true });
      const name = `${id}${ext}`;
      fs.copyFileSync(audio, path.join(this._clips, name));
      return name;
    } catch (err) {
      log(`clip not kept (${err.message}); the words are`);
      return null;
    }
  }

  /**
   * Newest first.
   * @param {object} [q]
   * @param {number} [q.limit]   at most LIST_MAX
   * @param {number} [q.before]  only lines said before this time (ms)
   * @param {string} [q.source]  only this source
   */
  list(q = {}) {
    const limit = Math.max(1, Math.min(LIST_MAX, Math.floor(Number(q.limit)) || 30));
    const before = Number.isFinite(Number(q.before)) && Number(q.before) > 0 ? Number(q.before) : Infinity;
    const source = SOURCES.includes(q.source) ? q.source : null;
    const out = [];
    for (let i = this._lines.length - 1; i >= 0 && out.length < limit; i--) {
      const e = this._lines[i];
      if (e.t >= before) continue;
      if (source && e.source !== source) continue;
      out.push(e);
    }
    return out;
  }

  /** The absolute path of a kept clip, or null. Only names this index holds. */
  clipPath(name) {
    if (typeof name !== "string" || !/^[0-9]{14}-[0-9a-f]{8}\.[a-z0-9]{2,4}$/.test(name)) return null;
    if (!this._lines.some((e) => e.clip === name)) return null;
    const abs = path.join(this._clips, name);
    return fs.existsSync(abs) ? abs : null;
  }

  /** Deletes old clips, drops old lines, and holds the clip folder under its size. */
  prune() {
    const now = this._now();
    let clipsGone = 0;
    let changed = false;
    const dropClip = (e) => {
      try { fs.unlinkSync(path.join(this._clips, e.clip)); } catch (_) {}
      delete e.clip;
      clipsGone++;
      changed = true;
    };
    if (this._clipDays > 0) {
      for (const e of this._lines) if (e.clip && now - e.t > this._clipDays * DAY_MS) dropClip(e);
    }
    if (this._maxClipBytes > 0) {
      const sized = [];
      let total = 0;
      for (const e of this._lines) {
        if (!e.clip) continue;
        let size = 0;
        try { size = fs.statSync(path.join(this._clips, e.clip)).size; } catch (_) {}
        sized.push([e, size]);
        total += size;
      }
      for (const [e, size] of sized) {
        if (total <= this._maxClipBytes) break;
        dropClip(e);
        total -= size;
      }
    }
    let linesGone = 0;
    if (this._textDays > 0) {
      const keep = this._lines.filter((e) => now - e.t <= this._textDays * DAY_MS);
      linesGone = this._lines.length - keep.length;
      if (linesGone) { this._lines = keep; changed = true; }
    }
    if (changed) this._persist();
    if (clipsGone || linesGone) log(`pruned ${clipsGone} clip(s), ${linesGone} line(s)`);
    return { clips: clipsGone, lines: linesGone };
  }

  start() {
    if (this._timer) return;
    try { this.prune(); } catch (_) {}
    this._timer = setInterval(() => { try { this.prune(); } catch (_) {} }, 6 * 60 * 60 * 1000);
    if (this._timer.unref) this._timer.unref();
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  get size() { return this._lines.length; }
}

/** What anyone may read of a kept line. */
function publicLine(e, audioBase = "/audio-said/") {
  const out = { id: e.id, at: new Date(e.t).toISOString(), text: e.text, source: e.source, speaker: e.speaker, composer: e.composer };
  if (e.title) out.title = e.title;
  if (e.cut) out.cut = true;
  if (e.clip) out.audioUrl = audioBase + e.clip;
  return out;
}

module.exports = { SaidOnAir, publicLine, isHers, sourceOf, SOURCES, MAX_TEXT_CHARS };
