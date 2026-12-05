/**
 * interview-voice.js — Kannaka's voice in the live interview, one sentence at
 * a time.
 *
 * Nick's choice, with her agreement (2026-12-05): in the interview she speaks
 * with the Edge voice en-US-MichelleNeural (edge-tts, already an engine on
 * the station, well under a second per sentence on O1). The Piper voice of
 * the DJ persona (stock amy, or DJ_PIPER_MODEL) is the automatic fallback,
 * rendered with Piper only: a sentence that edge-tts just failed is not sent
 * to edge-tts a second time.
 *
 * This is the interview's own setting. It is a persona object handed to
 * voice-engine.synthesize (personaDef), not an entry in voice-personas.json:
 * the DJ, news, oration and gossip voices are not touched.
 *
 *   INTERVIEW_VOICE=edge|piper          default edge
 *   INTERVIEW_EDGE_VOICE=<edge voice>   default en-US-MichelleNeural
 *   INTERVIEW_EDGE_TIMEOUT_MS           default 4000: past this the same
 *                                       sentence is rendered with Piper
 *   INTERVIEW_EDGE_RETRY_MS             default 60000: after edge-tts failed
 *                                       or ran late, Piper is used directly
 *                                       for this long (edge-tts has broken
 *                                       for days before, 2026-10-12)
 *
 * Loudness: both paths go through voice-engine's post-process, which brings
 * every clip to the station target (−18 LUFS). The Edge persona carries no
 * other DSP.
 *
 * A sentence that was started on Edge and overtaken by the Piper fallback is
 * spoken once, in whichever voice finished the job first after the timeout;
 * the other render is thrown away.
 */

"use strict";

const fs = require("fs");
const path = require("path");

const DEFAULT_EDGE_VOICE = "en-US-MichelleNeural";

function num(env, name, dflt) {
  const v = Number(env[name]);
  return env[name] != null && env[name] !== "" && Number.isFinite(v) && v >= 0 ? v : dflt;
}

/** The interview's voice settings, read from the environment. Pure. */
function voiceConfig(env = process.env) {
  const engine = String(env.INTERVIEW_VOICE || "edge").toLowerCase() === "piper" ? "piper" : "edge";
  const voice = /^[A-Za-z]{2,3}-[A-Za-z]{2,4}-[A-Za-z0-9]+$/.test(String(env.INTERVIEW_EDGE_VOICE || "")) ? env.INTERVIEW_EDGE_VOICE : DEFAULT_EDGE_VOICE;
  return {
    engine, edgeVoice: voice,
    edgeTimeoutMs: num(env, "INTERVIEW_EDGE_TIMEOUT_MS", 4000),
    edgeRetryMs: num(env, "INTERVIEW_EDGE_RETRY_MS", 60000),
    // The fallback is the Piper voice of this persona.
    fallbackPersona: env.INTERVIEW_FALLBACK_PERSONA || "dj",
  };
}

/** The persona object for the Edge voice. Edge only: the fallback is ours to time. */
function edgePersona(cfg) {
  return { name: "interview", label: "Kannaka (live interview)", engine: ["edge"], edge: { voice: cfg.edgeVoice }, dsp: {} };
}

/** The fallback: the named persona's Piper voice, Piper only, loudness pass only. */
function piperFallback(voiceEngine, cfg) {
  if (typeof voiceEngine.resolvePersona !== "function") return { persona: cfg.fallbackPersona };
  const p = voiceEngine.resolvePersona(cfg.fallbackPersona) || {};
  return { personaDef: { name: "interview-fallback", label: "Kannaka (live interview, Piper)", engine: ["piper"], piper: p.piper, dsp: {} } };
}

/**
 * @param {object} o
 * @param {object}   o.voiceEngine  { synthesize(opts, cb(err, path, engine)) }
 * @param {function} o.decode       (file, cb(err, pcm))
 * @param {string}   o.voiceDir
 * @param {NodeJS.ProcessEnv} [o.env]
 * @param {function} [o.now] [o.setTimeout] [o.clearTimeout] [o.log]
 * @returns {function(string): Promise<{pcm, file, engine, fallback?: string}>} plus .stats
 */
function createInterviewSynth(o) {
  const env = o.env || process.env;
  const now = o.now || Date.now;
  const setT = o.setTimeout || setTimeout, clearT = o.clearTimeout || clearTimeout;
  const log = o.log || ((m) => console.warn(`   [interview-voice] ${m}`));
  const stats = { edge: 0, piper: 0, edgeFailed: 0, edgeLate: 0, lastEdgeError: null };
  let n = 0;
  let edgeBadUntil = 0;

  const render = (sentence, how) => new Promise((resolve, reject) => {
    try { fs.mkdirSync(o.voiceDir, { recursive: true }); } catch (_) {}
    const outPath = path.join(o.voiceDir, `interview_${now()}_${++n}_${how.tag}.mp3`);
    const opts = how.personaDef ? { text: sentence, personaDef: how.personaDef, outPath } : { text: sentence, persona: how.persona, outPath };
    o.voiceEngine.synthesize(opts, (err, finalPath, engine) => {
      if (err || !finalPath) return reject(err || new Error("no audio"));
      o.decode(finalPath, (dErr, pcm) => {
        if (dErr) { fs.unlink(finalPath, () => {}); return reject(dErr); }
        resolve({ pcm, file: finalPath, engine: engine || how.tag });
      });
    });
  });
  const discard = (p) => p.then((r) => { if (r && r.file) fs.unlink(r.file, () => {}); }, () => {});

  function synth(sentence) {
    const cfg = voiceConfig(env);
    const piper = () => render(sentence, { tag: "piper", ...piperFallback(o.voiceEngine, cfg) }).then((r) => { stats.piper++; return r; });
    if (cfg.engine === "piper") return piper();
    if (now() < edgeBadUntil) return piper().then((r) => ({ ...r, fallback: "edge-tts is resting after a failure" }));

    return new Promise((resolve, reject) => {
      let settled = false, fallbackStarted = false, edgeDone = false;
      const edge = render(sentence, { tag: "edge", personaDef: edgePersona(cfg) });
      const startFallback = (why) => {
        if (fallbackStarted || settled) return;
        fallbackStarted = true;
        edgeBadUntil = now() + cfg.edgeRetryMs;
        log(`edge-tts ${why}; this sentence in her Piper voice, and Piper for the next ${Math.round(cfg.edgeRetryMs / 1000)} s`);
        piper().then(
          (r) => { if (settled) return discard(Promise.resolve(r)); settled = true; if (!edgeDone) discard(edge); resolve({ ...r, fallback: why }); },
          (e) => {
            if (settled) return;
            // Piper failed too. A late Edge render may still land.
            if (edgeDone) { settled = true; reject(e); }
            else edge.then((r) => { if (!settled) { settled = true; stats.edge++; resolve(r); } }, () => { if (!settled) { settled = true; reject(e); } });
          });
      };
      const timer = cfg.edgeTimeoutMs > 0 ? setT(() => { stats.edgeLate++; startFallback(`took longer than ${cfg.edgeTimeoutMs} ms`); }, cfg.edgeTimeoutMs) : null;
      edge.then(
        (r) => {
          edgeDone = true;
          if (timer) clearT(timer);
          if (settled) return discard(Promise.resolve(r));
          // Late but first: it is spoken; the Piper render is dropped when it lands.
          settled = true; stats.edge++; resolve(r);
        },
        (e) => {
          edgeDone = true;
          if (timer) clearT(timer);
          stats.edgeFailed++; stats.lastEdgeError = String(e && e.message).slice(-200);
          startFallback("failed");
        });
    });
  }
  synth.stats = stats;
  return synth;
}

module.exports = { createInterviewSynth, voiceConfig, edgePersona, piperFallback, DEFAULT_EDGE_VOICE };
