/**
 * interview-runtime.js — the live interview wired to the station: her mind on
 * the bus, her radio voice, the mixer, /stream, the live switch, the host
 * page's HTTP routes and its microphone socket.
 *
 * server/interview.js is the turn machine and knows none of this; everything
 * here is passed to it. Tests build the machine with stand-ins instead.
 *
 * Auth: every /api/interview/* route needs the operator's bearer token
 * (RADIO_ADMIN_TOKEN, the same gate as /api/live/start). The microphone
 * socket cannot carry a header from a browser, so `start` hands the host
 * page a one-interview ticket, and a socket is a microphone only after it
 * sent that ticket. A socket without it is a listener like any other.
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { Interview } = require("./interview");
const interviewMemory = require("./interview-memory");
const { InterviewMixer, decodeToPcm } = require("./lib/interview-mixer");
const { askAgent } = require("./lib/nats-request");
const { createInterviewSynth } = require("./lib/interview-voice");
const voiceWriteback = require("./voice-writeback");

function envNum(name, dflt) {
  const v = Number(process.env[name]);
  return process.env[name] != null && process.env[name] !== "" && Number.isFinite(v) ? v : dflt;
}

/**
 * @param {object} o
 * @param {object}   o.live               LiveBroadcast
 * @param {function} o.getIcecastSource   () => IcecastSource | null
 * @param {function} o.getMusicDir
 * @param {string}   o.voiceDir           where rendered sentences are written
 * @param {object}   [o.flux]             publishLiveStatus(bool)
 * @param {function} [o.broadcastState]
 * @param {function} [o.getCurrentTrack]
 * @param {object}   [o.voiceEngine]      default ./voice-engine
 * @param {function} [o.ask]              test seam: (text) => { promise, abort }
 * @param {function} [o.synth]            test seam
 * @param {string}   [o.journalDir]
 */
function createInterviewRuntime(o) {
  const voiceEngine = o.voiceEngine || require("./voice-engine");
  const journalDir = o.journalDir || path.join(voiceWriteback.radioDataDir(), "interviews");
  const agent = process.env.INTERVIEW_AGENT || "kannaka-prime";
  const log = (m) => console.log(`   [interview] ${m}`);

  // ── the bed: a quiet loop from the station's own sound library ──
  let bedPcm = null;
  (function loadBed() {
    try {
      const { SoundLibrary } = require("./sound-library");
      const name = process.env.INTERVIEW_BED || "late-night-radio";
      if (name === "none") return;
      const file = new SoundLibrary({ log: () => {} }).bed(name);
      if (!file) return; // the mixer's synthesized room tone is the fallback
      decodeToPcm(file, (err, pcm) => {
        if (err) return log(`bed "${name}" could not be decoded (${err.message}); using the synthesized room tone`);
        bedPcm = pcm.length > 44100 * 90 ? pcm.subarray(0, 44100 * 90) : pcm;
        log(`bed "${name}" ready (${Math.round(bedPcm.length / 44100)} s loop)`);
      });
    } catch (_) { /* no library: room tone */ }
  })();

  // ── her mind ──
  const ask = o.ask || ((askText) => askAgent({
    agent,
    from: "kannaka-radio (live interview, on air)",
    text: askText,
    mode: process.env.INTERVIEW_ASK_MODE || undefined,
    timeoutMs: envNum("INTERVIEW_ASK_TIMEOUT_MS", 90000) + 5000,
  }));

  // ── her voice: one sentence at a time (lib/interview-voice.js) ──
  // The interview's own voice setting (Edge en-US-MichelleNeural, the DJ Piper
  // voice as the timed fallback); no other voice on the station changes.
  const synth = o.synth || createInterviewSynth({ voiceEngine, decode: decodeToPcm, voiceDir: o.voiceDir });

  const stream = {
    beginLive: (meta) => { const s = o.getIcecastSource(); return s ? s.beginLive(meta) : false; },
    writeLive: (chunk) => { const s = o.getIcecastSource(); return s ? s.writeLive(chunk) : false; },
    endLive: () => { const s = o.getIcecastSource(); return s ? s.endLive() : false; },
  };

  const memoryDelayMs = envNum("INTERVIEW_MEMORY_DELAY_MS", 30000);
  let memoryTimer = null;
  let lastJournal = null;

  const interview = new Interview({
    ask, synth, stream,
    live: o.live,
    createMixer: (m) => new InterviewMixer({
      ...m,
      bedPcm: bedPcm || undefined,
      micGainDb: envNum("INTERVIEW_MIC_GAIN_DB", 0),
      voiceGainDb: envNum("INTERVIEW_VOICE_GAIN_DB", 0),
      bedLevelDb: envNum("INTERVIEW_BED_LEVEL_DB", -40),
    }),
    recordDir: () => path.join(o.getMusicDir(), "live"),
    journalDir,
    onAirChange: (onAir, meta) => {
      const md = require("./icecast-metadata");
      if (o.flux) { try { o.flux.publishLiveStatus(onAir); } catch (_) {} }
      if (onAir) md.hold({ title: meta.label, album: "Kannaka Radio" });
      else {
        md.release();
        const t = o.getCurrentTrack ? o.getCurrentTrack() : null;
        if (t) md.updateMetadata(t);
      }
      if (o.broadcastState) { try { o.broadcastState(); } catch (_) {} }
    },
    // His words go into her memory only after the interview, only with his
    // yes for this interview, and after a short grace in which he can still
    // say "not this one" on the host page.
    afterEnd: (journalPath, journal) => {
      lastJournal = journalPath;
      if (!journal || journal.storeMemory !== true) return;
      if (memoryTimer) clearTimeout(memoryTimer);
      memoryTimer = setTimeout(() => {
        memoryTimer = null;
        interviewMemory.storeInterview(journalPath).catch((e) => console.error(`   [interview-memory] ERROR ${e && e.message}`));
      }, memoryDelayMs);
      if (memoryTimer.unref) memoryTimer.unref();
    },
    opts: {
      guest: process.env.INTERVIEW_GUEST || "Nick",
      askTimeoutMs: envNum("INTERVIEW_ASK_TIMEOUT_MS", 90000),
      micIdleMs: envNum("INTERVIEW_MIC_IDLE_MS", 45000),
      maxMs: envNum("INTERVIEW_MAX_MINUTES", 120) * 60000,
      synthConcurrency: envNum("INTERVIEW_SYNTH_CONCURRENCY", 2),
    },
  });

  // An interview a restart cut short has answers waiting: store them now.
  const bootResume = setTimeout(() => {
    interviewMemory.resumePending(journalDir).then((r) => {
      if (r.length) log(`memory: resumed ${r.length} interview(s) with answers waiting: ${r.map((x) => `${path.basename(x.file, ".json")}=${x.status}`).join(", ")}`);
    }).catch((e) => console.error(`   [interview-memory] ERROR resume failed: ${e && e.message}`));
  }, envNum("INTERVIEW_MEMORY_RESUME_DELAY_MS", 120000));
  if (bootResume.unref) bootResume.unref();

  // ── the microphone socket ──────────────────────────────────

  /**
   * A text frame {type:"interview_mic", ticket, rate} from a socket. With the
   * running interview's ticket the socket becomes its microphone and gets its
   * events; without it nothing changes.
   */
  function attachSocket(ws, msg) {
    if (!msg || !interview.ticketOk(msg.ticket)) {
      try { ws.send(JSON.stringify({ type: "interview_mic_denied" })); } catch (_) {}
      return false;
    }
    const rate = Number(msg.rate);
    ws._interviewMic = true;
    ws._interviewRate = Number.isFinite(rate) && rate >= 8000 && rate <= 96000 ? Math.round(rate) : 44100;
    if (!ws._interviewUnsub) {
      ws._interviewUnsub = interview.subscribe((evt) => {
        if (ws.readyState !== 1) return;
        try { ws.send(JSON.stringify({ type: "interview_event", event: evt })); } catch (_) {}
      });
      ws.on("close", () => { if (ws._interviewUnsub) { ws._interviewUnsub(); ws._interviewUnsub = null; } });
    }
    try { ws.send(JSON.stringify({ type: "interview_mic_ok", snapshot: interview.snapshot() })); } catch (_) {}
    return true;
  }

  /**
   * A binary frame from a socket. True when it was consumed here: a
   * microphone socket's frames never reach the old live-chunk path, also
   * after the interview ended (that path starts live mode on any frame).
   */
  function binaryFrame(ws, buf) {
    if (!ws._interviewMic) return false;
    interview.micFrame(buf, ws._interviewRate);
    return true;
  }

  // ── HTTP ───────────────────────────────────────────────────

  const json = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); };

  /**
   * /api/interview/*. Returns true when the request was answered here.
   * @param {function} adminOk   (req, res) => boolean; answers 401/503 itself
   * @param {function} readBody  (req, res, cb(bodyText))
   */
  function handleHttp(req, res, parsed, adminOk, readBody) {
    const p = parsed.pathname;
    if (!p.startsWith("/api/interview/")) return false;
    // The gate comes first, for every route and every method.
    if (!adminOk(req, res)) return true;
    const withBody = (fn) => readBody(req, res, (raw) => {
      let body = {};
      if (raw && raw.trim()) {
        try { body = JSON.parse(raw); } catch (_) { return json(res, 400, { ok: false, error: "body is not JSON" }); }
      }
      try { fn(body && typeof body === "object" ? body : {}); }
      catch (e) { json(res, e.code === "busy" ? 409 : 500, { ok: false, error: e.message }); }
    });
    const memoryFile = () => (interview.id ? path.join(journalDir, `${interview.id}.json`) : lastJournal);

    if (p === "/api/interview/status" && req.method === "GET") {
      const f = memoryFile();
      // The ticket rides along (this route is behind the operator token) so a
      // reloaded host page can take its microphone socket back.
      json(res, 200, { ok: true, ...interview.snapshot(), ticket: interview.active() ? interview.ticket : null, memory: f ? interviewMemory.status(f) : null, memoryDelayMs });
      return true;
    }
    if (p === "/api/interview/clip" && req.method === "GET") {
      const file = interview.clipFile(parsed.searchParams.get("seq"));
      if (!file || !fs.existsSync(file)) { json(res, 404, { ok: false, error: "no such clip" }); return true; }
      res.writeHead(200, { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" });
      fs.createReadStream(file).pipe(res);
      return true;
    }
    if (req.method !== "POST") { json(res, 405, { ok: false, error: "POST" }); return true; }

    if (p === "/api/interview/start") {
      withBody((b) => {
        const r = interview.start({ storeMemory: b.storeMemory === true, guest: b.guest });
        json(res, 200, { ok: true, id: r.id, ticket: r.ticket, state: interview.state });
      });
      return true;
    }
    if (p === "/api/interview/turn") {
      withBody((b) => { const r = interview.turn({ text: b.text, source: b.source }); json(res, r.ok ? 200 : 409, r); });
      return true;
    }
    if (p === "/api/interview/retry") { const r = interview.retry(); json(res, r.ok ? 200 : 409, r); return true; }
    if (p === "/api/interview/resume") { const r = interview.resume(); json(res, r.ok ? 200 : 409, r); return true; }
    if (p === "/api/interview/end") { const r = interview.end(); json(res, r.ok ? 200 : 409, r); return true; }
    if (p === "/api/interview/stop") {
      // Answered at once; the recording finishes closing behind it.
      interview.stop("stopped by the host").catch(() => {});
      json(res, 200, { ok: true, state: interview.state });
      return true;
    }
    if (p === "/api/interview/memory") {
      withBody((b) => {
        const f = memoryFile();
        if (!f || !fs.existsSync(f)) return json(res, 404, { ok: false, error: "no interview journal" });
        if (b.action === "withdraw") {
          if (memoryTimer) { clearTimeout(memoryTimer); memoryTimer = null; }
          interview.storeMemory = false;
          return json(res, 200, { ...interviewMemory.withdraw(f), memory: interviewMemory.status(f) });
        }
        if (b.action === "retry") {
          if (interview.active()) return json(res, 409, { ok: false, error: "the interview is still running" });
          interviewMemory.storeInterview(f).catch(() => {});
          return json(res, 202, { ok: true, memory: interviewMemory.status(f) });
        }
        json(res, 400, { ok: false, error: 'action must be "retry" or "withdraw"' });
      });
      return true;
    }
    json(res, 404, { ok: false, error: "no such interview route" });
    return true;
  }

  return { interview, attachSocket, binaryFrame, handleHttp, journalDir };
}

module.exports = { createInterviewRuntime };
