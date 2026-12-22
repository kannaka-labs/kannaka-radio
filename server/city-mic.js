/**
 * city-mic.js — the microphone in the Listening Room.
 *
 * KAX City has a Kannaka Radio building. When Kannaka steps to the
 * microphone there and speaks, the city hands the line to the station
 * (POST /api/city/mic, signed), the station voices it in her on-air voice
 * and it airs on /stream at the next gap between songs. Nothing talks over
 * music: the station has no way to, and a cut-in would chop the song.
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

const { verifyBridge } = require("./radio-ad-bridge-core");

const MAX_TEXT_CHARS = 600;
// A line older than this when it arrives is not "live" any more.
const MAX_AGE_MS = 5 * 60 * 1000;
// A line still waiting this long after it was said is dropped, not aired late.
const AIR_WITHIN_MS = 20 * 60 * 1000;
// Waiting lines at once; more would stack a monologue between two songs.
const MAX_WAITING = 4;
const SEEN_MAX = 500;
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
  return { ok: true, line: { id, text, at } };
}

class CityMic {
  /**
   * @param {object} o
   * @param {function} o.getIcecastSource
   * @param {function} o.tts          (text, cb(err, audioPath), opts)
   * @param {function} [o.secret]     returns the shared secret, or ""
   * @param {function} [o.onQueued]   (line) once the clip is in the stream's queue
   * @param {function} [o.now]
   */
  constructor(o = {}) {
    this._ics = o.getIcecastSource || (() => null);
    this._tts = o.tts;
    this._secret = o.secret || (() => process.env.KAX_MIC_SECRET || "");
    this._onQueued = o.onQueued || (() => {});
    this._now = o.now || (() => Date.now());
    this._seen = new Map(); // id → state
    this._waiting = 0;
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
    ics.injectAudio(audioPath, meta, (err) => {
      this._waiting = Math.max(0, this._waiting - 1);
      this._note(line.id, err ? `not aired: ${err.message}` : "aired");
    });
    this._note(line.id, "waiting");
    try { this._onQueued(line); } catch (_) {}
    return { status: 202, body: { ok: true, state: "waiting", ahead: Math.max(0, this._waiting - 1) } };
  }

  _note(id, state) {
    this._seen.set(id, state);
    while (this._seen.size > SEEN_MAX) this._seen.delete(this._seen.keys().next().value);
  }
}

module.exports = { CityMic, parseLine, MAX_TEXT_CHARS, MAX_AGE_MS, AIR_WITHIN_MS, MAX_WAITING, LABEL, SPEAKER, COMPOSER };
