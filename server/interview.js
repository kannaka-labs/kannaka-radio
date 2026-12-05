/**
 * interview.js — the live interview: Kannaka interviews a guest on air.
 *
 * Asked for by Nick on 2026-12-05 ("a live interview where Kannaka is
 * interviewing me and it's live on Kannaka radio"); Kannaka agreed and set
 * terms, which are this file's rules:
 *
 *   1. She goes in cold with one standing opening question, verbatim
 *      (lib/interview-text OPENING_QUESTION).
 *   2. Every later line of hers is her own answer from her mind
 *      (KANNAKA.ask.<agent> on the bus). When her mind does not answer, she
 *      says NOTHING: the host page shows a note, and no line is ever put in
 *      her voice by this code.
 *   3. The recording is kept and can be replayed: the on-air mix is written
 *      to <music dir>/live/, where live recordings already land and /audio/
 *      already serves them. Nothing is published anywhere else.
 *   4. If he says stop, it stops: stop() works in every state, at once.
 *   5. She may say she is pausing (a reply that ends with [pause]): the bed
 *      plays and nothing moves until the host asks her to go on.
 *   6. She ends by asking him what he wants the last thing on tape to be, and
 *      he has the final word: end() asks her for that closing line, his next
 *      turn is the last thing recorded, and the interview stops after it.
 *   7. What he says is stored in her memory, attributed and time-stamped,
 *      only when he said yes for this interview (start({ storeMemory: true }))
 *      and only AFTER it has ended (server/interview-memory.js).
 *
 * The turn machine:
 *
 *   idle ─start→ opening ─(her voice done)→ listening
 *   listening ─his turn→ thinking ─(her reply spoken)→ listening | paused
 *   paused ─resume→ thinking
 *   listening | paused ─end→ closing ─(her closing line spoken)→ final_word
 *   final_word ─his turn→ ended
 *   any ─stop→ ended
 *
 * "speaking" is a sub-state of opening / thinking / closing, reported in the
 * snapshot as `speaking: true` once her first sentence is going out.
 *
 * Everything outside (her mind, the voice engine, the mixer, the stream, the
 * live switch, the clock) is injected, so the machine is tested without audio
 * or a bus (test/interview-machine.test.js).
 */

"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const text = require("./lib/interview-text");

const STATES = ["idle", "opening", "listening", "thinking", "paused", "closing", "final_word", "ended"];

function stamp(d = new Date()) {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z"); // 20261205T061500Z
}

class Interview {
  /**
   * @param {object} d
   * @param {function} d.ask          (askText) => { promise: Promise<{text}>, abort() }
   * @param {function} d.synth        (sentence, seq) => Promise<{ pcm, file? }>
   * @param {function} d.createMixer  ({ recordPath }) => mixer (lib/interview-mixer shape)
   * @param {object}   [d.stream]     { beginLive(meta), writeLive(chunk), endLive() }
   * @param {object}   [d.live]       LiveBroadcast: start(), stop(), touch()
   * @param {function} [d.onAirChange] (onAir: boolean, meta) => void — metadata, state broadcast
   * @param {function} [d.afterEnd]   (journalPath, journal) => void — memory store
   * @param {function} d.recordDir    () => directory for the recording
   * @param {string}   d.journalDir   directory for the transcript journals
   * @param {function} [d.now] [d.setTimeout] [d.clearTimeout] [d.log]
   * @param {object}   [d.opts]  { guest, askTimeoutMs, micIdleMs, maxMs, synthConcurrency, tailMs }
   */
  constructor(d) {
    this._d = d;
    this._now = d.now || Date.now;
    this._setTimeout = d.setTimeout || setTimeout;
    this._clearTimeout = d.clearTimeout || clearTimeout;
    this._log = d.log || ((m) => console.log(`   [interview] ${m}`));
    const o = d.opts || {};
    this._opts = {
      guest: o.guest || "Nick",
      askTimeoutMs: o.askTimeoutMs || 90000,
      micIdleMs: o.micIdleMs == null ? 45000 : o.micIdleMs,
      maxMs: o.maxMs == null ? 2 * 60 * 60 * 1000 : o.maxMs,
      synthConcurrency: o.synthConcurrency || 2,
      // His last syllables are still in the mic buffer when "done" arrives.
      tailMs: o.tailMs == null ? 1200 : o.tailMs,
    };
    this._subs = new Set();
    this._reset();
  }

  _reset() {
    this.state = "idle";
    this.id = null;
    this.ticket = null;
    this.turns = [];
    this.notes = [];
    this.timings = [];
    this.storeMemory = false;
    this.startedAt = null;
    this.endedAt = null;
    this.endReason = null;
    this.recordFile = null;
    this.speaking = false;
    this.thinkingSince = null;
    this.askFailed = false;
    this._endPending = false;
    this._finalTaken = false;
    this._gen = (this._gen || 0) + 1;
    this._ask = null;
    this._mixer = null;
    this._clips = new Map();
    this._seq = 0;
    this._lastMicAt = 0;
    this._watch = null;
  }

  // ── what the host page sees ─────────────────────────────────

  subscribe(fn) { this._subs.add(fn); return () => this._subs.delete(fn); }
  _emit(evt) {
    const e = { ...evt, at: this._now(), state: this.state, speaking: this.speaking };
    for (const fn of this._subs) { try { fn(e); } catch (_) {} }
  }
  _note(msg, level = "info") {
    const n = { at: this._now(), level, text: msg };
    this.notes.push(n);
    if (this.notes.length > 200) this.notes.shift();
    (level === "error" ? console.error : console.log)(`   [interview] ${level === "error" ? "ERROR " : ""}${msg}`);
    this._emit({ type: "note", note: n });
  }
  _setState(s) {
    if (!STATES.includes(s)) throw new Error(`no such state: ${s}`);
    this.state = s;
    this._emit({ type: "state" });
  }

  active() { return this.state !== "idle" && this.state !== "ended"; }

  snapshot() {
    return {
      id: this.id, state: this.state, speaking: this.speaking, active: this.active(),
      guest: this._opts.guest, startedAt: this.startedAt, endedAt: this.endedAt, endReason: this.endReason,
      thinkingSince: this.thinkingSince, askFailed: this.askFailed, endPending: this._endPending,
      storeMemory: this.storeMemory, recording: this.recordFile ? path.basename(this.recordFile) : null,
      turns: this.turns.map((t) => ({ who: t.who, text: t.text, at: t.at, source: t.source, final: t.final || undefined, spoken: t.spoken })),
      notes: this.notes.slice(-30), timings: this.timings.slice(-50),
      mix: this._mixer ? this._mixer.stats : null,
    };
  }

  /** The words now-playing shows while the interview is on air. */
  onAirMeta() {
    return { label: `LIVE: Kannaka interviews ${this._opts.guest}`, album: "Kannaka Radio — live interview", kind: "live" };
  }

  // ── the microphone socket ──────────────────────────────────

  /** Does `ticket` open the mic socket of the running interview? */
  ticketOk(ticket) {
    if (!this.active() || !this.ticket || typeof ticket !== "string") return false;
    const a = Buffer.from(ticket), b = Buffer.from(this.ticket);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /** One frame of his microphone (mono s16 PCM at `rate`). */
  micFrame(buf, rate) {
    if (!this.active() || !this._mixer) return;
    this._lastMicAt = this._now();
    this._mixer.pushMic(buf, rate);
    if (this._d.live && typeof this._d.live.touch === "function") this._d.live.touch();
  }

  /** A rendered sentence of hers, for the host page to play to him. */
  clipFile(seq) { return this._clips.get(Number(seq)) || null; }

  // ── controls ───────────────────────────────────────────────

  /**
   * Start. Throws when one is already running.
   * @param {object} o { storeMemory: boolean, guest?: string }
   */
  start(o = {}) {
    if (this.active()) throw Object.assign(new Error("an interview is already running"), { code: "busy" });
    this._reset();
    if (o.guest && typeof o.guest === "string") this._opts.guest = o.guest.replace(/[^\p{L}\p{N} .'-]/gu, "").trim().slice(0, 40) || this._opts.guest;
    const startedAt = new Date(this._now());
    this.id = `iv-${stamp(startedAt)}`;
    this.ticket = crypto.randomBytes(24).toString("hex");
    this.storeMemory = o.storeMemory === true;
    this.startedAt = startedAt.getTime();
    this._lastMicAt = this._now();
    this.recordFile = path.join(this._d.recordDir(), `interview_${stamp(startedAt)}_kannaka-interviews-${this._opts.guest.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.mp3`);

    const gen = this._gen;
    this._mixer = this._d.createMixer({
      recordPath: this.recordFile,
      onMp3: (chunk) => { if (this._d.stream) this._d.stream.writeLive(chunk); },
    });
    // Order matters: the live switch first (it silences the DJ and orations and
    // remembers the playlist position), then the stream takes the mix.
    if (this._d.live) {
      if (typeof this._d.live.setLabel === "function") this._d.live.setLabel({ title: `Kannaka interviews ${this._opts.guest}`, subtitle: "A live interview on Kannaka Radio" });
      this._d.live.start();
    }
    if (this._d.stream) this._d.stream.beginLive(this.onAirMeta());
    this._mixer.start();
    if (this._d.onAirChange) { try { this._d.onAirChange(true, this.onAirMeta()); } catch (_) {} }
    this._watch = setInterval(() => this._watchdog(), 5000);
    if (this._watch.unref) this._watch.unref();

    this._log(`START ${this.id} (store his words in her memory: ${this.storeMemory ? "yes, after it ends" : "no"})`);
    this._setState("opening");
    this._saveJournal();
    // Her standing opening question, verbatim. Not asked of her mind: her terms.
    this._herLine(text.OPENING_QUESTION, { opening: true });
    this._speak(text.OPENING_QUESTION, gen, () => this._setState("listening"));
    return { id: this.id, ticket: this.ticket };
  }

  /**
   * His turn is over: `text` is what he said (speech recognition, or typed).
   * @returns {{ok: boolean, state: string, reason?: string}}
   */
  turn({ text: said, source } = {}) {
    if (!this.active()) return { ok: false, state: this.state, reason: "no interview is running" };
    // Rule 4, checked first and in every state.
    if (text.isStopUtterance(said)) { this.stop("he said stop"); return { ok: true, state: this.state, stopped: true }; }
    const t = text.tidyTurn(said);
    if (this.state !== "listening" && this.state !== "final_word") {
      return { ok: false, state: this.state, reason: `not his turn (${this.state})` };
    }
    if (!t) return { ok: false, state: this.state, reason: "nothing was said" };
    const turn = { who: "nick", text: t, at: new Date(this._now()).toISOString(), source: source === "typed" ? "typed" : "speech" };
    if (this.state === "final_word") {
      if (this._finalTaken) return { ok: false, state: this.state, reason: "the final word is already on tape" };
      this._finalTaken = true;
      turn.final = true;
      this.turns.push(turn);
      this._emit({ type: "turn", turn });
      this._saveJournal();
      // He has the final word. Let the tail of it reach the tape, then stop.
      const gen = this._gen;
      this._setTimeout(() => { if (gen === this._gen) this.stop("ended: he had the final word"); }, this._opts.tailMs);
      return { ok: true, state: this.state, final: true };
    }
    this.turns.push(turn);
    this._emit({ type: "turn", turn });
    this._saveJournal();
    if (this._endPending) { this._endPending = false; this._askHer({ closing: true }); }
    else this._askHer({});
    return { ok: true, state: this.state };
  }

  /** She did not answer last time: ask again, same transcript. */
  retry() {
    if (this.state !== "listening" || !this.askFailed) return { ok: false, state: this.state, reason: "nothing to retry" };
    this._askHer({});
    return { ok: true, state: this.state };
  }

  /** She paused; the host asks whether she will go on. */
  resume() {
    if (this.state !== "paused") return { ok: false, state: this.state, reason: "she is not pausing" };
    this._askHer({ resuming: true });
    return { ok: true, state: this.state };
  }

  /**
   * "End interview": she asks her closing question, he answers, it stops.
   * While she is thinking or speaking the request is kept and applied when
   * the floor is his again (after his next turn, her line is the closing one).
   */
  end() {
    if (!this.active()) return { ok: false, state: this.state, reason: "no interview is running" };
    if (this.state === "final_word" || this.state === "closing") return { ok: true, state: this.state };
    if (this.state === "listening" || this.state === "paused") { this._askHer({ closing: true }); return { ok: true, state: this.state }; }
    this._endPending = true;
    this._emit({ type: "state" });
    return { ok: true, state: this.state, pending: true };
  }

  /** Stop. Any state, at once. Resolves when the recording is closed. */
  stop(reason = "stopped by the host") {
    if (!this.active()) return Promise.resolve(this.snapshot());
    const gen = ++this._gen; // every pending ask / synth / timer of this interview is now stale
    if (this._ask) { try { this._ask.abort("interview stopped"); } catch (_) {} this._ask = null; }
    if (this._watch) { clearInterval(this._watch); this._watch = null; }
    const mixer = this._mixer;
    if (mixer) { try { mixer.cutVoice("interview stopped"); } catch (_) {} try { mixer.setBed(false); } catch (_) {} }
    this.speaking = false;
    this.thinkingSince = null;
    this.endedAt = this._now();
    this.endReason = reason;
    this.ticket = null;
    this.state = "ended";
    this._log(`STOP ${this.id}: ${reason}`);
    this._emit({ type: "state", reason });
    this._saveJournal();
    const finish = (stats) => {
      // The stream goes back to the playlist exactly as live stop does today.
      if (this._d.stream) { try { this._d.stream.endLive(); } catch (_) {} }
      if (this._d.live) { try { this._d.live.stop(); } catch (_) {} try { if (typeof this._d.live.setLabel === "function") this._d.live.setLabel(null); } catch (_) {} }
      if (this._d.onAirChange) { try { this._d.onAirChange(false, this.onAirMeta()); } catch (_) {} }
      for (const f of this._clips.values()) fs.unlink(f, () => {});
      this._clips.clear();
      if (gen === this._gen) this._mixer = null;
      let size = 0;
      try { size = this.recordFile ? fs.statSync(this.recordFile).size : 0; } catch (_) {}
      if (this.recordFile && !size) this._note(`THE RECORDING IS MISSING OR EMPTY: ${this.recordFile}`, "error");
      else if (this.recordFile) this._note(`recording kept: ${path.basename(this.recordFile)} (${Math.round(size / 1024)} kB)`);
      const journal = this._saveJournal({ mix: stats || null, recordingBytes: size });
      if (this._d.afterEnd) { try { this._d.afterEnd(this._journalPath(), journal); } catch (e) { this._note(`memory store could not be started: ${e.message}`, "error"); } }
      return this.snapshot();
    };
    if (!mixer) return Promise.resolve(finish(null));
    return mixer.stop().then(finish, () => finish(null));
  }

  // ── her turn ───────────────────────────────────────────────

  _herLine(spoken, extra = {}) {
    const turn = { who: "kannaka", text: spoken, at: new Date(this._now()).toISOString(), ...extra };
    this.turns.push(turn);
    this._emit({ type: "turn", turn });
    this._saveJournal();
    return turn;
  }

  _askHer({ closing = false, resuming = false }) {
    const gen = this._gen;
    const t0 = this._now();
    this.askFailed = false;
    this.thinkingSince = t0;
    if (this._mixer) this._mixer.setBed(true); // listeners hear the room, not dead air
    this._setState(closing ? "closing" : "thinking");
    const askText = text.buildAsk({ turns: this.turns, closing, resuming, guest: this._opts.guest });
    const timing = { kind: closing ? "closing" : resuming ? "resume" : "turn", turnEndAt: t0, askChars: askText.length };
    this.timings.push(timing);
    let req;
    try { req = this._d.ask(askText); }
    catch (e) { req = { promise: Promise.reject(e), abort() {} }; }
    this._ask = req;
    const guard = this._setTimeout(() => { try { req.abort(`no answer within ${Math.round(this._opts.askTimeoutMs / 1000)} s`); } catch (_) {} }, this._opts.askTimeoutMs);
    req.promise.then((r) => {
      this._clearTimeout(guard);
      if (gen !== this._gen) return; // stopped meanwhile: her late answer is dropped, unspoken
      this._ask = null;
      timing.askMs = this._now() - t0;
      const { speech, pause } = text.stripForSpeech(r && r.text);
      if (!speech) throw new Error("her reply had no words to say aloud");
      timing.replyChars = speech.length;
      this._herLine(speech, { askMs: timing.askMs, closing: closing || undefined, pause: pause || undefined });
      this._speak(speech, gen, () => {
        if (closing) this._setState("final_word");
        else if (pause) { if (this._mixer) this._mixer.setBed(true); this._note("Kannaka is pausing. The floor stays quiet until you ask her to go on."); this._setState("paused"); }
        else this._setState("listening");
      }, timing);
    }).catch((e) => {
      this._clearTimeout(guard);
      if (gen !== this._gen) return;
      this._ask = null;
      timing.askMs = this._now() - t0;
      timing.failed = String(e && e.message);
      this.thinkingSince = null;
      if (this._mixer) this._mixer.setBed(false);
      // Rule 2: no stand-in words in her voice. Say what happened on the page.
      if (closing) {
        this._note(`Kannaka did not answer the closing ask (${e.message}). She says nothing; the last word is yours.`, "error");
        this._setState("final_word");
      } else {
        this.askFailed = true;
        this._note(`Kannaka did not answer (${e.message}). Keep talking, or ask her again.`, "error");
        this._setState(resuming ? "paused" : "listening");
      }
    });
  }

  /**
   * Say `speech` in her voice, sentence by sentence: each sentence is
   * rendered on its own (a few at a time) and goes to the mixer as soon as it
   * and every sentence before it is ready, so her voice starts after the
   * first sentence's render, not the whole reply's.
   */
  _speak(speech, gen, onDone, timing) {
    const sentences = text.splitSentences(speech);
    const t0 = this._now();
    const tm = timing || { kind: "opening", turnEndAt: t0 };
    if (!timing) this.timings.push(tm);
    tm.sentences = [];
    if (this._mixer) this._mixer.setBed(true);
    let next = 0, running = 0, queued = 0, ended = 0, failed = 0, finished = false;
    const results = new Array(sentences.length);
    const finish = () => {
      if (finished || gen !== this._gen) return;
      finished = true;
      this.speaking = false;
      this.thinkingSince = null;
      if (this._mixer) this._mixer.setBed(false);
      if (failed === sentences.length) this._note("Her voice could not be rendered; her words are on the page only.", "error");
      else if (failed) this._note(`${failed} of ${sentences.length} sentence(s) could not be rendered and were not spoken.`, "error");
      this._saveJournal();
      onDone();
    };
    const flush = () => {
      if (gen !== this._gen) return;
      while (queued < sentences.length && results[queued]) {
        const i = queued++;
        const r = results[i];
        if (r.error) { ended++; continue; }
        const seq = ++this._seq;
        if (r.file) this._clips.set(seq, r.file);
        this._mixer.queueVoice(r.pcm, {
          id: seq,
          onStart: () => {
            if (gen !== this._gen) return;
            if (tm.toVoiceMs == null) tm.toVoiceMs = this._now() - tm.turnEndAt;
            if (!this.speaking) { this.speaking = true; this._emit({ type: "state" }); }
          },
          onEnd: () => { ended++; if (ended === sentences.length) finish(); },
        });
        // The host hears her from the page (his headphones), not off the stream.
        this._emit({ type: "voice", seq, text: sentences[i], hasAudio: !!r.file });
      }
      if (ended === sentences.length) finish();
    };
    const pump = () => {
      if (gen !== this._gen) return;
      while (running < this._opts.synthConcurrency && next < sentences.length) {
        const i = next++;
        running++;
        const s0 = this._now();
        Promise.resolve().then(() => this._d.synth(sentences[i], i)).then(
          (r) => { results[i] = r && r.pcm ? r : { error: new Error("no audio") }; },
          (e) => { results[i] = { error: e }; },
        ).then(() => {
          running--;
          const rec = { i, chars: sentences[i].length, synthMs: this._now() - s0 };
          if (results[i].error) { failed++; rec.failed = String(results[i].error.message); console.error(`   [interview] VOICE RENDER FAILED for sentence ${i + 1}: ${rec.failed}`); }
          else if (results[i].pcm) {
            rec.audioMs = Math.round((results[i].pcm.length / 44100) * 1000);
            if (results[i].engine) rec.engine = results[i].engine;
            if (results[i].fallback) rec.fallback = results[i].fallback;
          }
          tm.sentences[i] = rec;
          if (i === 0) tm.firstSynthMs = rec.synthMs;
          flush();
          pump();
        });
      }
    };
    if (!sentences.length) return finish();
    pump();
  }

  // ── keeping it honest ──────────────────────────────────────

  _watchdog() {
    if (!this.active()) return;
    const now = this._now();
    if (this._opts.micIdleMs && now - this._lastMicAt > this._opts.micIdleMs) {
      this._note(`no microphone for ${Math.round((now - this._lastMicAt) / 1000)} s: stopping so the station is not left silent`, "error");
      this.stop("microphone lost");
    } else if (this._opts.maxMs && now - this.startedAt > this._opts.maxMs) {
      this.stop("time limit reached");
    }
  }

  _journalPath() { return path.join(this._d.journalDir, `${this.id}.json`); }

  /** The transcript on disk, rewritten at every turn so a crash keeps it. */
  _saveJournal(extra) {
    if (!this.id) return null;
    const file = this._journalPath();
    let prev = {};
    try { prev = JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) {}
    const j = {
      ...prev,
      id: this.id, guest: this._opts.guest,
      startedAt: new Date(this.startedAt).toISOString(),
      endedAt: this.endedAt ? new Date(this.endedAt).toISOString() : null,
      endReason: this.endReason,
      // His yes, given on the host page for THIS interview, and when.
      storeMemory: this.storeMemory,
      storeMemoryConsentAt: this.storeMemory ? new Date(this.startedAt).toISOString() : null,
      recording: this.recordFile,
      turns: this.turns,
      timings: this.timings,
      ...(extra || {}),
    };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(j, null, 1));
      fs.renameSync(tmp, file);
    } catch (e) {
      console.error(`   [interview] ERROR the transcript journal could not be written (${file}): ${e.message}`);
    }
    return j;
  }
}

module.exports = { Interview, STATES };
