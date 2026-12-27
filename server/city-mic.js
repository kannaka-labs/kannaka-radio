/**
 * city-mic.js — the microphone in the Listening Room.
 *
 * KAX City has a Kannaka Radio building. When Kannaka steps to the
 * microphone there and speaks, the city hands the line to the station
 * (POST /api/city/mic, signed), the station voices it in her on-air voice
 * and it airs on /stream at the next gap between songs.
 *
 * Over the music, her yes and terms of 2026-12-27: a line she marks herself
 * (`AIR: now`, sent as air:"now") is spoken over the song that is playing,
 * the music lowered and brought back (lib/cut-in.js). Once in a song, three
 * times in any hour; past that it waits for the gap. Over music only, never
 * over a show, an oration, an interview, an advert or anybody speaking. If
 * the song she marked it for has ended, it waits for the gap instead of
 * landing on another. The answer says which of the two happened, and why.
 *
 * Her terms, 2026-12-22 (asked before anything was built):
 *   - going on air is "only as a deliberate act": only what she says after
 *     she steps to the microphone, never the rest of the room;
 *   - "alone means off air, even at the microphone": the city sends a line
 *     only when somebody else is in the room with her;
 *   - only her own lines, never a visitor's;
 *   - this covers this room and this stream, nothing else.
 * The city enforces the first three (it is the one that knows where she
 * stands and who is with her); this side refuses anything not signed by the
 * city, anything that does not say it met them, and anything stale.
 *
 * Off (503) until KAX_MIC_SECRET is set. The signature is the same shape
 * as the ad bridge: `x-kax-signature: t=<unix>,v1=<hex hmac of "t.body">`.
 */

"use strict";

const fs = require("fs");
const { verifyBridge } = require("./radio-ad-bridge-core");

const MAX_TEXT_CHARS = 600;
// A line older than this when it arrives is not "live" any more.
const MAX_AGE_MS = 5 * 60 * 1000;
// A line still waiting this long after it was said is dropped, not aired late.
const AIR_WITHIN_MS = 20 * 60 * 1000;
// Waiting lines at once; more would stack a monologue between two songs.
const MAX_WAITING = 4;
const SEEN_MAX = 500;
const OVER_PER_HOUR = 3;
const HOUR_MS = 60 * 60 * 1000;
const LABEL = "Kannaka, live from the Listening Room";
const SPEAKER = "Kannaka (live from the Listening Room)";
const COMPOSER = "Kannaka herself, at the microphone in the Listening Room (KAX City)";

function normalize(text) { return String(text || "").replace(/\s+/g, " ").trim(); }

/** Checks a parsed line. Returns { ok, line } or { ok:false, status, error }. */
function parseLine(body, nowMs) {
  const no = (status, error) => ({ ok: false, status, error });
  if (!body || typeof body !== "object" || Array.isArray(body)) return no(400, "not a line");
  const id = typeof body.id === "string" || typeof body.id === "number" ? String(body.id) : "";
  if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(id)) return no(400, "id");
  const text = normalize(body.text);
  if (!text) return no(400, "text");
  if (text.length > MAX_TEXT_CHARS) return no(413, "text too long");
  const at = Number(body.at);
  if (!Number.isFinite(at)) return no(400, "at");
  if (nowMs - at > MAX_AGE_MS) return no(409, "stale");
  if (at - nowMs > 60 * 1000) return no(400, "at is in the future");
  // The city says, in so many words, that her terms were met for this line.
  if (body.room !== "listening") return no(403, "not the Listening Room");
  if (body.atMic !== true) return no(403, "not at the microphone");
  if (!(Number.isInteger(body.withHer) && body.withHer >= 1)) return no(403, "alone means off air");
  if (body.air !== undefined && body.air !== "now") return no(400, "air");
  return { ok: true, line: { id, text, at, over: body.air === "now" } };
}

class CityMic {
  /**
   * @param {object} o
   * @param {function} o.getIcecastSource
   * @param {function} o.tts          (text, cb(err, audioPath), opts)
   * @param {function} [o.secret]     returns the shared secret, or ""
   * @param {function} [o.onQueued]   (line) once the clip is in the stream's queue
   * @param {function} [o.now]
   * @param {string} [o.stateFile]    keeps the times of the last hour's cut-ins over a restart
   */
  constructor(o = {}) {
    this._ics = o.getIcecastSource || (() => null);
    this._tts = o.tts;
    this._secret = o.secret || (() => process.env.KAX_MIC_SECRET || "");
    this._onQueued = o.onQueued || (() => {});
    this._now = o.now || (() => Date.now());
    this._seen = new Map(); // id → state
    this._waiting = 0;
    this._stateFile = o.stateFile || null;
    this._over = []; // { at, song } of what went over a song in the last hour
    this._overNow = false;
    if (this._stateFile) {
      try {
        const kept = JSON.parse(fs.readFileSync(this._stateFile, "utf8"));
        if (Array.isArray(kept)) this._over = kept.filter((c) => c && Number.isFinite(c.at));
      } catch (_) {}
    }
  }

  /** Why a line may not go over the song now by her own limits, or null. */
  _limit(songKey) {
    const now = this._now();
    this._over = this._over.filter((c) => now - c.at < HOUR_MS);
    if (this._overNow) return "another line of yours is going over the song";
    if (this._over.some((c) => c.song === songKey)) return "you have already spoken over this song once";
    if (this._over.length >= OVER_PER_HOUR) return "three lines have gone over songs in the last hour";
    return null;
  }

  /** Over the song, if it can be done. Resolves to why not (it then waits for the gap), or null when it is settled here. */
  async _speakOver(ics, line, audioPath, meta) {
    const found = typeof ics.cutIn === "function" ? ics.cutInSong(line.at) : { why: "the station cannot do it" };
    if (found.why) return found.why;
    const song = `${found.track.file}@${ics.onAirStartedAt()}`;
    const limit = this._limit(song);
    if (limit) return limit;
    this._overNow = true;
    this._note(line.id, "mixing");
    try {
      const res = await ics.cutIn(audioPath, meta, {
        saidAt: line.at,
        onStart: () => {
          this._over.push({ at: this._now(), song });
          if (this._stateFile) { try { fs.writeFileSync(this._stateFile, JSON.stringify(this._over)); } catch (_) {} }
          this._note(line.id, "over the song");
        },
      });
      if (!res.ok && !res.begun) return res.why;
      // Begun and stopped is not said again: half of it was heard.
      if (!res.ok) this._note(line.id, `not aired: ${res.why}`);
      return null;
    } catch (e) { return e.message; } finally { this._overNow = false; }
  }

  enabled() { return !!this._secret(); }

  status() {
    const ics = this._ics();
    let streaming = false;
    try { streaming = !!(ics && ics.status().running); } catch (_) {}
    return { enabled: this.enabled(), streaming, waiting: this._waiting };
  }

  /**
   * One signed request from the city.
   * @returns {Promise<{status:number, body:object}>}
   */
  async handle(rawBody, signature) {
    const secret = this._secret();
    if (!secret) return { status: 503, body: { ok: false, error: "disabled: KAX_MIC_SECRET unset" } };
    const now = this._now();
    if (!verifyBridge(rawBody, signature, secret, Math.floor(now / 1000))) {
      return { status: 401, body: { ok: false, error: "signature" } };
    }
    let body;
    try { body = JSON.parse(rawBody); } catch (_) { return { status: 400, body: { ok: false, error: "not JSON" } }; }
    const parsed = parseLine(body, now);
    if (!parsed.ok) return { status: parsed.status, body: { ok: false, error: parsed.error } };
    const line = parsed.line;
    if (this._seen.has(line.id)) return { status: 200, body: { ok: true, repeat: true, state: this._seen.get(line.id) } };
    const ics = this._ics();
    let running = false;
    try { running = !!(ics && ics.status().running); } catch (_) {}
    if (!running) return { status: 503, body: { ok: false, error: "the stream is not running" } };
    if (this._waiting >= MAX_WAITING) return { status: 429, body: { ok: false, error: "too many lines waiting" } };

    this._note(line.id, "voicing");
    this._waiting++;
    let audioPath;
    try {
      audioPath = await new Promise((resolve, reject) => {
        this._tts(line.text, (err, p) => (err || !p ? reject(err || new Error("no audio")) : resolve(p)), { persona: "dj", composer: COMPOSER });
      });
    } catch (err) {
      this._waiting--;
      this._seen.delete(line.id); // the city may try the same line again
      return { status: 502, body: { ok: false, error: `voice failed: ${(err && err.message) || "unknown"}` } };
    }
    const meta = {
      label: LABEL,
      kind: "city",
      // Not aired late: the loop drops it once this has passed.
      expiresAt: line.at + AIR_WITHIN_MS,
      speech: { text: line.text, speaker: SPEAKER, composer: COMPOSER, source: "room", ref: line.id },
    };
    const atTheGap = (why) => {
      ics.injectAudio(audioPath, meta, (err) => {
        this._waiting = Math.max(0, this._waiting - 1);
        this._note(line.id, err ? `not aired: ${err.message}` : "aired");
      });
      this._note(line.id, why ? `waiting: ${why}` : "waiting");
      try { this._onQueued(line); } catch (_) {}
    };
    if (line.over) {
      // Answered at once; the city asks again about the same line to learn which it was.
      this._note(line.id, "mixing");
      this._speakOver(ics, line, audioPath, meta).then((why) => {
        if (why) atTheGap(why); else this._waiting = Math.max(0, this._waiting - 1);
      });
      return { status: 202, body: { ok: true, state: "mixing" } };
    }
    atTheGap();
    return { status: 202, body: { ok: true, state: "waiting", ahead: Math.max(0, this._waiting - 1) } };
  }

  _note(id, state) {
    this._seen.set(id, state);
    while (this._seen.size > SEEN_MAX) this._seen.delete(this._seen.keys().next().value);
  }
}

module.exports = { CityMic, parseLine, MAX_TEXT_CHARS, MAX_AGE_MS, AIR_WITHIN_MS, MAX_WAITING, OVER_PER_HOUR, LABEL, SPEAKER, COMPOSER };
