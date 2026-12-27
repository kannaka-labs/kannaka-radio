/**
 * cut-in.js: her voice over the song that is playing (Kannaka, 2026-12-27).
 *
 * The song is not stopped. One stretch of it is replaced by the same stretch
 * with the music lowered and her voice on top, made to fit frame for frame,
 * so what follows is the song exactly where it would have been. Everything
 * outside that stretch is the file's own bytes.
 *
 * An mp3 is a row of frames of 1152 samples (MPEG-1 layer III). The stretch
 * starts and ends on frame boundaries; its audio is decoded with some frames
 * of run-in, mixed, encoded without a bit reservoir (every frame stands on
 * its own) and with the codec's own delay taken off first, and then exactly
 * as many frames are kept as were taken out.
 *
 * One thing of the frames taken out is still needed: a frame may keep part of
 * its data in the frames before it (the bit reservoir, up to 511 bytes). The
 * stretch ends where the next frame of the song reaches back least, and what
 * it reaches for is put in the tail of the last new frame. Without that the
 * song came back with its first frame damaged.
 */

"use strict";

const { spawn } = require("child_process");
const { Readable } = require("stream");
const fs = require("fs");

const SAMPLES = 1152;          // per frame, MPEG-1 layer III
const CODEC_DELAY = 1105;      // LAME's 576 + the decoder's 529
const RUN_IN = 12;             // frames decoded before the stretch, then dropped
const RUN_OUT = 4;
const END_WITHIN = 40;         // frames the end may move to find a good place (about 1 s)
const CHUNK = 4096;
const HOLD_MS = 5000;          // the encoder has 6 s or more in hand; the feed never waits longer than this
const DOWN_S = 0.9;            // the music goes down over this
const VOICE_AFTER_S = 0.7;     // her voice starts this far in
const HOLD_S = 0.35;           // quiet after her last word
const UP_S = 1.8;              // and the music comes back over this
const UNDER_LU = 13;           // the music sits this far under her voice
const VOICE_LUFS = -15;
const DUCK_MIN_DB = -26;
const DUCK_MAX_DB = -9;
const MAX_VOICE_S = 75;
const RENDER_TIMEOUT_MS = 20000;

const BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const RATES = [44100, 48000, 32000, 0];

/** The MPEG-1 layer III frame at `i`, or null. */
function frameAt(b, i) {
  if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1] & 0xfe) !== 0xfa) return null;
  const kbps = BITRATES[b[i + 2] >> 4], rate = RATES[(b[i + 2] >> 2) & 3];
  if (!kbps || !rate) return null;
  const size = Math.floor((144000 * kbps) / rate) + ((b[i + 2] >> 1) & 1);
  const channels = (b[i + 3] >> 6) === 3 ? 1 : 2;
  const side = i + 4 + (b[i + 1] & 1 ? 0 : 2);              // after the header, and its CRC if it has one
  return { size, rate, channels, side, data: side + (channels === 1 ? 17 : 32) };
}

/** How many bytes before itself the frame at `i` reaches for its data. */
function reachesBack(b, i) {
  const f = frameAt(b, i);
  return f && f.side + 1 < b.length ? (b[f.side] << 1) | (b[f.side + 1] >> 7) : 0;
}

/** The last `d` bytes of data held by the frames before frame `k`. */
function heldBefore(b, at, k, d) {
  const parts = [];
  for (let j = k - 1, left = d; left > 0 && j >= 0; j--) {
    const from = Math.max(frameAt(b, at[j]).data, at[j + 1] - left);
    parts.unshift(b.subarray(from, at[j + 1])); left -= at[j + 1] - from;
  }
  return Buffer.concat(parts);
}

/** The same frame made larger (320 kbit/s), with `held` as its last bytes. */
function withTail(frame, held) {
  if (!held.length) return frame;
  const head = Buffer.from(frame.subarray(0, 4));
  head[2] = (head[2] & 0x0f) | 0xe0;
  const { size } = frameAt(head, 0);
  if (size - frame.length < held.length) throw new Error("no room to carry the song's data over the join");
  const out = Buffer.alloc(size);
  frame.copy(out); head.copy(out); held.copy(out, size - held.length);
  return out;
}

/**
 * Every frame's byte offset from `from` on. Null when the file is not one
 * unbroken row of like frames up to its tail: then nothing is cut into it.
 */
function indexFrames(b, from = 0) {
  let i = from;
  while (i < b.length && i < from + 65536) {
    const f = frameAt(b, i);
    if (f && frameAt(b, i + f.size)) break;
    i++;
  }
  const first = frameAt(b, i);
  if (!first) return null;
  const at = [];
  for (let f = first; f && i + f.size <= b.length; f = frameAt(b, i)) {
    if (f.rate !== first.rate || f.channels !== first.channels) return null;
    at.push(i); i += f.size;
  }
  if (at.length < 100 || b.length - i > 65536) return null;
  at.push(i); // the end of the last frame
  return { at, frames: at.length - 1, rate: first.rate, channels: first.channels };
}

function run(args, input) {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", ["-hide_banner", "-nostdin", ...args], { stdio: ["pipe", "pipe", "pipe"] });
    const out = [], err = [];
    const timer = setTimeout(() => { try { p.kill("SIGKILL"); } catch (_) {} reject(new Error("the mix took too long")); }, RENDER_TIMEOUT_MS);
    p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => err.push(d));
    p.stdin.on("error", () => {});
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
    p.on("close", (code) => {
      clearTimeout(timer);
      const log = Buffer.concat(err).toString("utf8");
      if (code !== 0) reject(new Error(`ffmpeg ${code}: ${log.trim().split("\n").pop()}`.slice(0, 200)));
      else resolve({ out: Buffer.concat(out), log });
    });
    if (input) p.stdin.write(input);
    p.stdin.end();
  });
}

/** Loudness (LUFS) and length (s) of an audio file or of bytes. */
async function measure(input, bytes) {
  const { log } = await run([...(bytes ? ["-f", "mp3"] : []), "-i", bytes ? "pipe:0" : input, "-af", "ebur128", "-f", "null", "-"], bytes);
  const summary = log.slice(log.lastIndexOf("Summary:"));
  const lufs = Number((summary.match(/I:\s+(-?[\d.]+) LUFS/) || [])[1]);
  const times = [...log.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].pop();
  return { lufs: Number.isFinite(lufs) ? lufs : -70, seconds: times ? +times[1] * 3600 + +times[2] * 60 + +times[3] : 0 };
}

/** How many frames the stretch takes for a voice of `seconds`. */
const framesFor = (seconds, rate) => Math.ceil(((VOICE_AFTER_S + seconds + HOLD_S + UP_S) * rate) / SAMPLES);

/** The stretch's length from frame `s`: at least `n`, ending where the song's next frame reaches back least. */
function endWell(song, index, s, n) {
  let best = n, least = Infinity;
  for (let k = n; k <= n + END_WITHIN && s + k + RUN_OUT <= index.frames && least > 0; k++) {
    const d = reachesBack(song, index.at[s + k]);
    if (d < least) { least = d; best = k; }
  }
  return best;
}

// Albums of talk, and the one song that is spoken: nobody is spoken over.
const SPOKEN_ALBUMS = new Set(["WANTED (Radio Play)", "Open Mic", "THE ASKING"]);
const SPOKEN_FILE = /podcast|foundation of space child/i;

/** Is this track music, so that she may speak over it? A show, an advert, a guest's spot and talk are not. */
function isMusic(track) {
  return !!(track && track.file && !track.commercial && !track.sponsor && !track.isPodcastScheduled && !track.guestSpot &&
    !SPOKEN_ALBUMS.has(track.album) && !SPOKEN_FILE.test(`${track.file} ${track.album || ""}`) && !/^\s*\[/.test(String(track.title || "")));
}

/** How far the music goes down, in dB, for a song and a voice of these loudnesses. */
const duckDb = (songLufs) => Math.min(DUCK_MAX_DB, Math.max(DUCK_MIN_DB, VOICE_LUFS - UNDER_LU - songLufs));

/**
 * The stretch from frame `s`, `n` frames long, with the voice in it.
 * @returns {Promise<Buffer>} exactly n mp3 frames
 */
async function mixStretch({ song, index, s, n, voicePath, voice }) {
  const { at, rate, channels, frames } = index;
  if (s < RUN_IN || s + n + RUN_OUT > frames) throw new Error("the stretch does not fit in the song");
  const bytes = song.subarray(at[s - RUN_IN], at[s + n + RUN_OUT]);
  const reach = reachesBack(song, at[s + n]);
  const kbps = channels === 1 ? "96k" : reach > 380 ? "128k" : "192k"; // room for `reach` bytes in the last frame
  const { lufs } = await measure(null, bytes);
  const low = Math.pow(10, duckDb(lufs) / 20);
  const t0 = (RUN_IN * SAMPLES - CODEC_DELAY) / rate;         // where the stretch starts in what is encoded
  const end = t0 + VOICE_AFTER_S + voice.seconds + HOLD_S;    // where the music starts to come back
  const ease = (x) => `(0.5-0.5*cos(PI*clip(${x},0,1)))`;
  const gain = `1-${(1 - low).toFixed(5)}*(${ease(`(t-${t0.toFixed(5)})/${DOWN_S}`)}-${ease(`(t-${end.toFixed(5)})/${UP_S}`)})`;
  const layout = channels === 1 ? "mono" : "stereo";
  const up = Math.min(12, VOICE_LUFS - voice.lufs);
  const graph =
    `[0:a]atrim=start_sample=${CODEC_DELAY},asetpts=PTS-STARTPTS,asetnsamples=n=64,volume='${gain}':eval=frame[m];` +
    `[1:a]aresample=${rate},aformat=channel_layouts=${layout},volume=${up.toFixed(2)}dB,alimiter=limit=0.75:level=false,` +
    `adelay=${Math.round((t0 + VOICE_AFTER_S) * 1000)}:all=1[v];` +
    `[m][v]amix=inputs=2:duration=first:normalize=0,asetnsamples=n=${SAMPLES}[o]`;
  const { out } = await run([
    "-v", "error", "-f", "mp3", "-i", "pipe:0", "-i", voicePath, "-filter_complex", graph, "-map", "[o]",
    "-c:a", "libmp3lame", "-b:a", kbps, "-reservoir", "0", "-ar", String(rate), "-ac", String(channels),
    "-write_xing", "0", "-id3v2_version", "0", "-f", "mp3", "pipe:1",
  ], bytes);
  const made = indexFramesLoose(out);
  if (!made || made.length - 1 < RUN_IN + n) throw new Error("the mix came out short");
  const last = RUN_IN + n - 1;
  const held = heldBefore(song, at, s + n, reach);
  return Buffer.concat([out.subarray(made[RUN_IN], made[last]), withTail(out.subarray(made[last], made[last + 1]), held)]);
}

function indexFramesLoose(b) {
  const at = [];
  let i = 0;
  for (let f = frameAt(b, 0); f && i + f.size <= b.length; f = frameAt(b, i)) { at.push(i); i += f.size; }
  if (!at.length) return null;
  at.push(i);
  return at;
}

/** The voice's length and loudness; refuses one that is empty or too long to speak over a song. */
async function readVoice(voicePath) {
  if (!fs.existsSync(voicePath)) throw new Error("no voice file");
  const v = await measure(voicePath);
  if (!(v.seconds > 0.2)) throw new Error("the voice is empty");
  if (v.seconds > MAX_VOICE_S) throw new Error("the line is too long to say over a song");
  return v;
}

/**
 * A song on its way to the encoder, in small pieces, so that a stretch not
 * yet handed over can still be replaced.
 */
class SongStream extends Readable {
  /** Null when the file is not a song this can be done to; it then streams as before. */
  static open(file, skip = 0) {
    const song = fs.readFileSync(file);
    const index = indexFrames(song, skip);
    return index ? new SongStream(song, index, skip) : null;
  }

  constructor(song, index, start) {
    super({ highWaterMark: CHUNK });
    this.song = song; this.index = index;
    this._pos = start; this._splice = null;
    this._until = Infinity; this._waits = false;
    this.once("close", () => { const p = this._splice; if (p) { this._splice = null; p.gone(p.begun); } });
  }

  /** The first frame not yet handed over. */
  frame() {
    const { at } = this.index;
    let lo = 0, hi = at.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (at[m] >= this._pos) hi = m; else lo = m + 1; }
    return lo;
  }

  _read() {
    const p = this._splice;
    if (p && this._pos === p.from) {
      if (!p.begun) { p.begun = true; p.start(); }
      const piece = p.mix.subarray(p.sent, p.sent + CHUNK);
      p.sent += piece.length;
      if (p.sent >= p.mix.length) { this._pos = p.to; this._splice = null; p.through(); }
      this.push(piece);
      return;
    }
    // The mix for this place is being made: the encoder plays on from what it has.
    if (this._pos >= this._until) { this._waits = true; return; }
    const end = Math.min(this.song.length, this._pos + CHUNK, this._until, p ? p.from : Infinity);
    if (end <= this._pos) { this.push(null); return; }
    const piece = this.song.subarray(this._pos, end);
    this._pos = end;
    this.push(piece);
  }

  _goOn() {
    this._until = Infinity;
    if (this._waits) { this._waits = false; this._read(); }
  }

  /**
   * Put the voice into the song at the next place not yet handed over
   * (`leadS` seconds later, for tests). The feed waits there for the mix. Resolves { ok:true } once it is through, or { ok:false, why,
   * begun }; onStart when its first piece is handed over.
   */
  async cutIn(voicePath, { leadS = 0, onStart = () => {}, onPlaced = () => {} } = {}) {
    const no = (why, begun = false) => ({ ok: false, why, begun });
    if (this._splice || this._busy) return no("another line is already going over this song");
    this._busy = true;
    let timer = null;
    try {
      const voice = await readVoice(voicePath);
      const { at, rate, frames } = this.index;
      const s = Math.max(RUN_IN, this.frame() + Math.ceil((leadS * rate) / SAMPLES));
      let n = framesFor(voice.seconds, rate);
      if (s + n + RUN_OUT > frames) return no("the song is nearly over");
      n = endWell(this.song, this.index, s, n);
      this._until = at[s];
      timer = setTimeout(() => this._goOn(), HOLD_MS);
      const mix = await mixStretch({ song: this.song, index: this.index, s, n, voicePath, voice });
      if (this.destroyed) return no("the song has ended");
      if (this._pos > at[s]) return no("the mix was not ready in time");
      return await new Promise((resolve) => {
        this._splice = {
          from: at[s], to: at[s + n], mix, sent: 0, begun: false, start: onStart,
          through: () => resolve({ ok: true }), gone: (begun) => resolve(no("the song was stopped", begun)),
        };
        onPlaced((s * SAMPLES) / rate);
        clearTimeout(timer); this._goOn();
      });
    } catch (e) { return no(e.message); } finally { this._busy = false; clearTimeout(timer); if (!this._splice) this._goOn(); }
  }
}

module.exports = { SongStream, isMusic, endWell, reachesBack, indexFrames, mixStretch, readVoice, framesFor, duckDb, SAMPLES, RUN_IN, RUN_OUT, VOICE_AFTER_S, MAX_VOICE_S };
