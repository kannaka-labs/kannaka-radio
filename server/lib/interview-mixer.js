/**
 * interview-mixer.js — one on-air signal out of two voices.
 *
 * The live interview has his microphone (PCM frames from the host page, over
 * the authenticated socket) and her voice (sentences rendered by the station's
 * voice engine). Listeners must hear both in ONE stream, so the mix is made
 * here, in the server, as plain 16-bit mono PCM at 44.1 kHz:
 *
 *     out = mic · micGain  +  her voice  +  bed · bedGain      (hard-limited)
 *
 * A wall-clock timer writes one 20 ms frame after another into a single
 * ffmpeg that encodes MP3. Its output goes two places at once: the station's
 * stream source (icecast-source writeLive) and the recording file. The clock
 * never waits for either input: a late microphone frame is silence, not a
 * stall, so a dropped browser cannot stop the stream.
 *
 * The bed is what listeners hear while she thinks: a quiet loop from the
 * station's sound library when there is one, else a soft synthesized room
 * tone. It fades in when asked and out when her voice starts. It is never her
 * voice and never words.
 *
 * mixFrame() is pure and is what the tests exercise; the class adds the
 * clock, the jitter buffer and the encoder.
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { spawn, execFile } = require("child_process");

const SR = 44100;
const FRAME_MS = 20;
const FRAME = (SR * FRAME_MS) / 1000; // 882 samples
const MIC_START_MS = 120;   // buffered before the mic starts playing out
const MIC_MAX_MS = 1200;    // more than this buffered: drop the oldest (latency cap)
const SENTENCE_GAP_MS = 180;
const BED_FADE_IN_MS = 700;
const BED_FADE_OUT_MS = 350;

const dbToGain = (db) => Math.pow(10, db / 20);

/**
 * Mix one frame. Pure.
 * @param {Int16Array|null} mic   FRAME samples or null (silence)
 * @param {Int16Array|null} voice FRAME samples or null
 * @param {Int16Array|null} bed   FRAME samples or null
 * @param {object} g  { mic, voice, bedFrom, bedTo } linear gains; the bed gain
 *   ramps from bedFrom to bedTo across the frame (no zipper noise)
 * @param {Int16Array} [out]
 */
function mixFrame(mic, voice, bed, g, out) {
  const n = FRAME;
  const o = out || new Int16Array(n);
  const gm = g.mic == null ? 1 : g.mic, gv = g.voice == null ? 1 : g.voice;
  const b0 = g.bedFrom || 0, b1 = g.bedTo == null ? b0 : g.bedTo;
  for (let i = 0; i < n; i++) {
    let s = 0;
    if (mic) s += mic[i] * gm;
    if (voice) s += voice[i] * gv;
    if (bed && (b0 || b1)) s += bed[i] * (b0 + (b1 - b0) * (i / n));
    // Soft knee into the ceiling, then a hard stop: two voices at once must
    // not wrap around.
    if (s > 26000) s = 26000 + (s - 26000) * 0.25;
    else if (s < -26000) s = -26000 + (s + 26000) * 0.25;
    o[i] = s > 32767 ? 32767 : s < -32768 ? -32768 : s | 0;
  }
  return o;
}

/** RMS level of s16 PCM in dBFS (−120 for silence). Pure. */
function rmsDb(pcm) {
  if (!pcm || !pcm.length) return -120;
  let sum = 0;
  const step = Math.max(1, Math.floor(pcm.length / 200000)); // a sample of a long loop is enough
  let n = 0;
  for (let i = 0; i < pcm.length; i += step) { sum += pcm[i] * pcm[i]; n++; }
  const rms = Math.sqrt(sum / n) / 32768;
  return rms > 0 ? 20 * Math.log10(rms) : -120;
}

/** Linear resample of mono s16 PCM to 44.1 kHz. Pure. */
function resampleTo44k(samples, fromRate) {
  if (fromRate === SR) return samples;
  const ratio = fromRate / SR;
  const n = Math.round((samples.length * SR) / fromRate);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const x = i * ratio, i0 = Math.floor(x), i1 = Math.min(samples.length - 1, i0 + 1), f = x - i0;
    out[i] = (samples[i0] * (1 - f) + samples[i1] * f) | 0;
  }
  return out;
}

/** A soft synthesized room tone, `seconds` long, loopable. Pure, fixed seed. */
function synthRoomTone(seconds = 8) {
  const n = Math.floor(SR * seconds);
  const out = new Int16Array(n);
  let seed = 0x2f6e2b1;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 - 0.5; };
  let lp1 = 0, lp2 = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    // Brown-ish noise (two one-pole low-passes) under two quiet low partials
    // whose periods divide the loop, so the loop point is silent of clicks.
    lp1 += 0.02 * (rnd() - lp1);
    lp2 += 0.05 * (lp1 - lp2);
    const swell = 0.75 + 0.25 * Math.sin((2 * Math.PI * t) / seconds);
    const tone = 0.5 * Math.sin(2 * Math.PI * 110 * t) + 0.35 * Math.sin(2 * Math.PI * 164.75 * t);
    out[i] = ((lp2 * 60000 + tone * 2600) * swell) | 0;
  }
  return out;
}

/** Decode any audio file to 44.1 kHz mono s16 PCM (ffmpeg). */
function decodeToPcm(file, cb, timeoutMs = 20000) {
  execFile("ffmpeg", ["-v", "error", "-nostdin", "-i", file, "-f", "s16le", "-ar", String(SR), "-ac", "1", "pipe:1"],
    { encoding: "buffer", maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs }, (err, stdout) => {
      if (err) return cb(err);
      if (!stdout || stdout.length < 2) return cb(new Error("decoded to nothing"));
      const even = stdout.length - (stdout.length % 2);
      const copy = Buffer.from(stdout.subarray(0, even)); // own, aligned buffer
      cb(null, new Int16Array(copy.buffer, copy.byteOffset, even / 2));
    });
}

class InterviewMixer {
  /**
   * @param {object} o
   * @param {function} [o.onMp3]        (chunk: Buffer) => void — the stream sink
   * @param {string}   [o.recordPath]   the mixed MP3 is also written here
   * @param {Int16Array} [o.bedPcm]     loop for the bed (default: synth room tone)
   * @param {number}   [o.micGainDb=0] [o.voiceGainDb=0]
   * @param {number}   [o.bedLevelDb=-40]  how loud the bed goes out (dBFS RMS),
   *   whatever the loop's own level: audible as "the room", well under a voice
   * @param {number}   [o.bedGainDb]       a fixed gain instead (tests)
   * @param {function} [o.spawn]        test seam
   * @param {function} [o.now]          test seam
   * @param {function} [o.log]
   */
  constructor(o = {}) {
    this._onMp3 = typeof o.onMp3 === "function" ? o.onMp3 : () => {};
    this._recordPath = o.recordPath || null;
    this._bed = o.bedPcm || synthRoomTone();
    this._bedPos = 0;
    this._gMic = dbToGain(o.micGainDb == null ? 0 : o.micGainDb);
    this._gVoice = dbToGain(o.voiceGainDb == null ? 0 : o.voiceGainDb);
    this._gBedMax = o.bedGainDb != null ? dbToGain(o.bedGainDb)
      : Math.min(4, dbToGain((o.bedLevelDb == null ? -40 : o.bedLevelDb) - rmsDb(this._bed)));
    this._bedGain = 0;
    this._bedOn = false;
    this._spawn = o.spawn || spawn;
    this._now = o.now || Date.now;
    this._log = o.log || ((m) => console.log(`   [interview-mix] ${m}`));
    this._mic = [];            // Int16Array pieces
    this._micSamples = 0;
    this._micPlaying = false;
    this._micMuted = false;
    this._voice = [];          // { id, pcm, pos, onStart, onEnd, started }
    this._gapLeft = 0;
    this._enc = null;
    this._rec = null;
    this._timer = null;
    this._t0 = 0;
    this._frames = 0;
    this._running = false;
    this.stats = { frames: 0, micFrames: 0, micUnderruns: 0, micDropped: 0, voiceClips: 0, bytesOut: 0, lateBursts: 0 };
  }

  start() {
    if (this._running) return;
    this._running = true;
    if (this._recordPath) {
      fs.mkdirSync(path.dirname(this._recordPath), { recursive: true });
      this._rec = fs.createWriteStream(this._recordPath);
      this._rec.on("error", (e) => { console.error(`[interview-mix] RECORDING WRITE FAILED: ${e.message}`); this._rec = null; });
    }
    // The same envelope the voice engine writes (44.1 kHz stereo 128 kbps, no
    // ID3/Xing), so the stream source sees one more run of plain MP3 frames.
    this._enc = this._spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin",
      "-f", "s16le", "-ar", String(SR), "-ac", "1", "-i", "pipe:0",
      "-c:a", "libmp3lame", "-b:a", "128k", "-ar", String(SR), "-ac", "2",
      "-id3v2_version", "0", "-write_xing", "0", "-flush_packets", "1", "-f", "mp3", "pipe:1"],
    { stdio: ["pipe", "pipe", "pipe"] });
    this._enc.stdin.on("error", () => {});
    this._enc.stdout.on("data", (chunk) => {
      this.stats.bytesOut += chunk.length;
      if (this._rec) this._rec.write(chunk);
      try { this._onMp3(chunk); } catch (_) {}
    });
    this._enc.stderr.on("data", (d) => this._log(`encoder: ${String(d).trim().slice(0, 200)}`));
    this._enc.on("exit", (code) => { if (this._running) console.error(`[interview-mix] ENCODER EXITED (code ${code}) while on air`); });
    this._t0 = this._now();
    this._frames = 0;
    this._timer = setInterval(() => this._tick(), FRAME_MS / 2);
  }

  /** Stop the clock, flush the encoder, close the recording. Resolves with the stats. */
  stop() {
    if (!this._running) return Promise.resolve(this.stats);
    this._running = false;
    clearInterval(this._timer);
    this._timer = null;
    for (const v of this._voice) { if (v.onEnd) { try { v.onEnd(new Error("stopped")); } catch (_) {} } }
    this._voice = [];
    this._mic = []; this._micSamples = 0;
    return new Promise((resolve) => {
      const enc = this._enc;
      this._enc = null;
      const finish = () => {
        if (this._rec) { const r = this._rec; this._rec = null; r.end(() => resolve(this.stats)); }
        else resolve(this.stats);
      };
      if (!enc) return finish();
      const kill = setTimeout(() => { try { enc.kill("SIGKILL"); } catch (_) {} }, 5000);
      enc.on("close", () => { clearTimeout(kill); finish(); });
      try { enc.stdin.end(); } catch (_) { finish(); }
    });
  }

  /** His microphone: mono s16 PCM at `rate`. */
  pushMic(buf, rate = SR) {
    if (!this._running || !buf || buf.length < 2) return;
    const even = buf.length - (buf.length % 2);
    const copy = Buffer.from(buf.subarray(0, even));
    let pcm = new Int16Array(copy.buffer, copy.byteOffset, even / 2);
    if (rate !== SR) pcm = resampleTo44k(pcm, rate);
    this._mic.push(pcm);
    this._micSamples += pcm.length;
    this.stats.micFrames++;
    const max = (SR * MIC_MAX_MS) / 1000;
    while (this._micSamples > max && this._mic.length > 1) {
      const d = this._mic.shift();
      this._micSamples -= d.length;
      this.stats.micDropped++;
    }
  }

  setMicMuted(m) { this._micMuted = !!m; }

  /** The bed under the silence while she thinks. */
  setBed(on) { this._bedOn = !!on; }

  /**
   * Queue one clip of her voice. Clips play in the order queued, with a short
   * gap. onStart fires when its first sample goes out, onEnd(err) when its
   * last does (or with an error when it was cut).
   */
  queueVoice(pcm, { id, onStart, onEnd } = {}) {
    if (!this._running) { if (onEnd) onEnd(new Error("mixer not running")); return; }
    this._voice.push({ id, pcm, pos: 0, onStart, onEnd, started: false });
  }

  /** Cut her voice now (Stop). Queued clips end with an error. */
  cutVoice(reason = "cut") {
    const q = this._voice;
    this._voice = [];
    this._gapLeft = 0;
    for (const v of q) { if (v.onEnd) { try { v.onEnd(new Error(reason)); } catch (_) {} } }
    return q.length;
  }

  voiceBusy() { return this._voice.length > 0; }

  _take(queue, n) {
    // n samples off the front of a list of Int16Array pieces, or null.
    const out = new Int16Array(n);
    let got = 0;
    while (got < n && queue.length) {
      const head = queue[0];
      const need = n - got;
      if (head.length <= need) { out.set(head, got); got += head.length; queue.shift(); }
      else { out.set(head.subarray(0, need), got); queue[0] = head.subarray(need); got = n; }
    }
    return got ? out : null;
  }

  _micFrame() {
    if (!this._micPlaying) {
      if (this._micSamples < (SR * MIC_START_MS) / 1000) return null;
      this._micPlaying = true;
    }
    if (this._micSamples < FRAME) {
      // Ran dry: silence for this frame, and rebuild the small cushion.
      if (this._micPlaying) this.stats.micUnderruns++;
      this._micPlaying = false;
      return null;
    }
    const f = this._take(this._mic, FRAME);
    this._micSamples -= FRAME;
    return this._micMuted ? null : f;
  }

  _voiceFrame() {
    if (this._gapLeft > 0) { this._gapLeft -= FRAME; return null; }
    const v = this._voice[0];
    if (!v) return null;
    if (!v.started) {
      v.started = true;
      this.stats.voiceClips++;
      if (v.onStart) { try { v.onStart(); } catch (_) {} }
    }
    const out = new Int16Array(FRAME);
    const left = v.pcm.length - v.pos;
    out.set(v.pcm.subarray(v.pos, v.pos + Math.min(FRAME, left)));
    v.pos += FRAME;
    if (v.pos >= v.pcm.length) {
      this._voice.shift();
      this._gapLeft = (SR * SENTENCE_GAP_MS) / 1000;
      if (v.onEnd) { try { v.onEnd(null); } catch (_) {} }
    }
    return out;
  }

  _bedFrame() {
    const want = this._bedOn && !this._voice.length ? this._gBedMax : 0;
    const from = this._bedGain;
    if (from === 0 && want === 0) return { bed: null, from: 0, to: 0 };
    const stepMs = want > from ? BED_FADE_IN_MS : BED_FADE_OUT_MS;
    const step = (this._gBedMax * FRAME_MS) / stepMs;
    const to = want > from ? Math.min(want, from + step) : Math.max(want, from - step);
    this._bedGain = to;
    const out = new Int16Array(FRAME);
    const L = this._bed.length;
    for (let i = 0; i < FRAME; i++) out[i] = this._bed[(this._bedPos + i) % L];
    this._bedPos = (this._bedPos + FRAME) % L;
    return { bed: out, from, to };
  }

  /** One frame of the mix (exposed for tests; the clock calls it). */
  nextFrame() {
    const mic = this._micFrame();
    const voice = this._voiceFrame();
    const b = this._bedFrame();
    this.stats.frames++;
    return mixFrame(mic, voice, b.bed, { mic: this._gMic, voice: this._gVoice, bedFrom: b.from, bedTo: b.to });
  }

  _tick() {
    if (!this._running || !this._enc) return;
    let due = Math.floor((this._now() - this._t0) / FRAME_MS) - this._frames;
    if (due <= 0) return;
    if (due > 25) {
      // The event loop was held for over half a second. Do not burst the
      // backlog into the encoder (that would push the stream ahead of the
      // clock); skip it and say so.
      this.stats.lateBursts++;
      this._frames += due - 5;
      due = 5;
    }
    for (let i = 0; i < due; i++) {
      const f = this.nextFrame();
      this._frames++;
      try { this._enc.stdin.write(Buffer.from(f.buffer, f.byteOffset, f.byteLength)); } catch (_) {}
    }
  }
}

module.exports = {
  InterviewMixer, mixFrame, resampleTo44k, synthRoomTone, decodeToPcm, dbToGain, rmsDb,
  SR, FRAME, FRAME_MS,
};
