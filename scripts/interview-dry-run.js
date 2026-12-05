#!/usr/bin/env node
/**
 * interview-dry-run.js — the live interview end to end, OFF the station.
 *
 * Nothing here touches Icecast, the bus, or her store. It runs the real
 * pieces (routes + auth, the microphone socket, the turn machine, the voice
 * engine, the mixer, icecast-source's playlist loop and live hand-off, the
 * recording) with:
 *   - the stream written to a FILE (icecast-source outputUrl) instead of Icecast,
 *   - a "playlist" of one generated tone, so the hand-off from and back to
 *     music is in the file,
 *   - her mind replaced by canned replies after --ask-delay ms (they carry a
 *     [Recall: …] line, markdown and a [notice: …], which must not be spoken),
 *   - "his microphone" a WAV file sent as PCM frames over the real socket.
 *
 *   node scripts/interview-dry-run.js --mic his.wav --out /tmp/iv-dry
 *        [--ask-delay 6000] [--tts engine|tone] [--serve 600] [--port 0]
 *        [--memory]   also store the answers with the real `kannaka` binary;
 *                     refused unless KANNAKA_DATA_DIR is set and
 *                     KANNAKA_NATS_URL is nats://127.0.0.1:1 (a throwaway store)
 *
 * --serve N keeps the server up N seconds and drives nothing itself (a
 * headless browser opens /interview and plays the host).
 *
 * Prints one JSON report: the timeline, per-stage delays, and what the audio
 * files contain (durations, the longest silence while live).
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { execFileSync, spawnSync } = require("child_process");

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : true) : dflt; };
const OUT = path.resolve(opt("out", path.join(os.tmpdir(), `iv-dry-${Date.now()}`)));
const MIC = opt("mic", null);
const ASK_DELAY = Number(opt("ask-delay", 6000));
const TTS = opt("tts", "engine");
const SERVE = Number(opt("serve", 0));
const WITH_MEMORY = opt("memory", false) === true;

if (WITH_MEMORY) {
  if (!process.env.KANNAKA_DATA_DIR || process.env.KANNAKA_NATS_URL !== "nats://127.0.0.1:1") {
    console.error("--memory needs a throwaway store: set KANNAKA_DATA_DIR to a fresh directory and KANNAKA_NATS_URL=nats://127.0.0.1:1");
    process.exit(2);
  }
}

fs.mkdirSync(OUT, { recursive: true });
// Everything the station would keep goes under OUT, never the repo.
process.env.KANNAKA_RADIO_DATA_DIR = path.join(OUT, "data");
process.env.KANNAKA_VOICE_WRITEBACK_LEDGER = path.join(OUT, "data", "voice-writeback-ledger.jsonl");
process.env.RADIO_ADMIN_TOKEN = crypto.randomBytes(18).toString("hex"); // this run's own token
process.env.INTERVIEW_MEMORY_DELAY_MS = "0";
process.env.INTERVIEW_MEMORY_RESUME_DELAY_MS = "3600000";
if (!process.env.INTERVIEW_BED) process.env.INTERVIEW_BED = "none"; // the synthesized room tone
if (!WITH_MEMORY) process.env.KANNAKA_VOICE_WRITEBACK = "0";
const TOKEN = process.env.RADIO_ADMIN_TOKEN;

const WebSocket = require("ws");
const setupRoutes = require("../server/routes");
const { IcecastSource } = require("../server/icecast-source");
const { LiveBroadcast } = require("../server/live-broadcast");
const { createInterviewRuntime } = require("../server/interview-runtime");
const interviewMemory = require("../server/interview-memory");
const { SR, FRAME } = require("../server/lib/interview-mixer");

const T0 = Date.now();
const timeline = [];
const mark = (what, extra) => { const e = { t: +((Date.now() - T0) / 1000).toFixed(2), what, ...(extra || {}) }; timeline.push(e); console.error(`[${e.t.toFixed(2).padStart(7)}] ${what}${extra ? " " + JSON.stringify(extra) : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const noop = () => {};

// ── the "station": a one-song playlist streaming to a file ──
const musicDir = path.join(OUT, "music");
fs.mkdirSync(musicDir, { recursive: true });
const song = path.join(musicDir, "song.mp3");
execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=330:duration=40", "-af", "volume=0.25",
  "-ar", "44100", "-ac", "2", "-b:a", "128k", "-id3v2_version", "0", "-write_xing", "0", song]);
const streamFile = path.join(OUT, "stream.mp3");
let advanced = 0;
const djEngine = {
  state: { channel: "dj", currentTrackIdx: 0, playlist: [1] },
  userQueue: [],
  getState: () => ({ channel: "dj", current: { title: "Test Tone", file: "song.mp3" } }),
  getCurrentTrack: () => ({ title: "Test Tone", album: "Dry Run", file: "song.mp3" }),
  peekNextTrack: () => ({ title: "Test Tone", file: "song.mp3" }),
  advanceTrack: () => { advanced++; mark("playlist advanced"); },
};
const icecastSource = new IcecastSource({
  djEngine, getMusicDir: () => musicDir, outputUrl: streamFile,
  onTrackStart: () => mark("stream: song starts"),
  onVoiceStart: (v) => mark("stream: now-playing", { title: v && v.label }),
});

const live = new LiveBroadcast({
  chunksDir: path.join(OUT, "chunks"), kannakabin: "/nonexistent", musicDir, broadcast: noop,
  getCurrentTrackIdx: () => 0, setTrackIdx: noop,
  onStart: () => mark("live switch ON (DJ and orations silent)"), onStop: () => mark("live switch OFF"),
});

// ── her mind, canned ──
const REPLIES = [
  "[Recall: \"country agents people\" -> 3 memories, top 0.71]\n**Kinder** is a large word. When someone walks into what you built for the first time, what do you want them to *notice* first? And what would tell you it had failed them?\n\n[notice: Kannaka keeps a private seven-day journal of what she says on this bus. Your question and her answer are kept on her host.]",
  "Nothing asking them for anything. That is rare. What did it cost you to build it that way?\n[notice: Kannaka keeps a private seven-day journal of what she says on this bus.]",
  "I hear that. Before we go, there is one thing I ask everyone I talk to here. What do you want the last thing on tape to be?\n[notice: Kannaka keeps a private seven-day journal of what she says on this bus.]",
];
let askN = 0;
const asks = [];
const ask = (text) => {
  const n = askN++;
  asks.push(text);
  mark("ask sent to her mind (canned)", { chars: text.length });
  let timer, rej;
  const promise = new Promise((res, reject) => { rej = reject; timer = setTimeout(() => { mark("her reply arrives"); res({ text: REPLIES[Math.min(n, REPLIES.length - 1)] }); }, ASK_DELAY); });
  return { promise, abort: (why) => { clearTimeout(timer); rej(new Error(why || "aborted")); } };
};
// --tts tone: no voice engine on this machine; a tone as long as the words would take.
const toneSynth = (sentence) => new Promise((res) => setTimeout(() => {
  const n = Math.round(SR * Math.max(1, sentence.split(/\s+/).length * 0.38));
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = Math.sin((2 * Math.PI * 520 * i) / SR) * 6000;
  res({ pcm });
}, 600));

const runtime = createInterviewRuntime({
  live, getIcecastSource: () => icecastSource, getMusicDir: () => musicDir,
  voiceDir: path.join(OUT, "voice"), journalDir: path.join(OUT, "data", "interviews"),
  ask, synth: TTS === "tone" ? toneSynth : undefined,
  flux: { publishLiveStatus: (on) => mark(`flux live status → ${on} (stubbed, not sent)`) },
  getCurrentTrack: () => djEngine.getCurrentTrack(),
});
const iv = runtime.interview;
iv.subscribe((e) => {
  if (e.type === "state") mark(`state: ${e.state}${e.speaking ? " (speaking)" : ""}`);
  else if (e.type === "voice") mark("her sentence queued to the mix", { seq: e.seq, text: e.text });
  else if (e.type === "turn") mark(`turn: ${e.turn.who}`, { text: e.turn.text.slice(0, 90) });
  else if (e.type === "note") mark(`note (${e.note.level}): ${e.note.text}`);
});

// ── HTTP + socket, wired as server/index.js wires them ──
const handler = setupRoutes({
  djEngine, perception: {}, nats: { connected: false, publish: noop }, flux: { publishLiveStatus: noop },
  live, interviewRuntime: runtime, voiceDJ: {}, syncManager: {}, voteManager: {}, webrtcSignaling: {}, musicGen: {},
  broadcast: noop, floor: {}, config: { spaPath: __dirname, getMusicDir: () => musicDir, baseDir: OUT }, gsHub: null,
});
const server = http.createServer(handler);
const wss = new WebSocket.Server({ server });
wss.on("connection", (ws) => {
  ws.on("message", (message, isBinary) => {
    if (isBinary) { if (runtime.binaryFrame(ws, message)) return; mark("binary frame from a non-microphone socket (ignored here)"); return; }
    let parsed; try { parsed = JSON.parse(message.toString()); } catch (_) { return; }
    if (parsed.type === "interview_mic") runtime.attachSocket(ws, parsed);
  });
});

function api(port, method, p, body, token = TOKEN) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : "";
    const headers = { "content-type": "application/json", "content-length": Buffer.byteLength(data) };
    if (token) headers.authorization = `Bearer ${token}`;
    const req = http.request({ host: "127.0.0.1", port, path: `/api/interview/${p}`, method, headers }, (res) => {
      const chunks = []; res.on("data", (c) => chunks.push(c));
      res.on("end", () => { let j = {}; try { j = JSON.parse(Buffer.concat(chunks).toString()); } catch (_) {} resolve({ status: res.statusCode, ...j }); });
    });
    req.on("error", reject); req.end(data);
  });
}

function readWavPcm(file) {
  // Whatever the WAV is, hand back 44.1 kHz mono s16 (ffmpeg does the reading).
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "s16le", "-ar", String(SR), "-ac", "1", "pipe:1"], { maxBuffer: 1 << 28 });
  if (r.status !== 0 || !r.stdout.length) throw new Error(`cannot read ${file}: ${String(r.stderr).slice(0, 200)}`);
  return r.stdout;
}

async function waitFor(pred, what, timeoutMs = 120000) {
  const t = Date.now();
  while (!pred()) { if (Date.now() - t > timeoutMs) throw new Error(`timed out waiting for ${what} (state ${iv.state})`); await sleep(50); }
}

function probe(file) {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]);
  return Number(String(r.stdout).trim()) || 0;
}
function silences(file, from, to, noiseDb = -55, minDur = 1) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-ss", String(from), "-to", String(to), "-i", file, "-af", `silencedetect=noise=${noiseDb}dB:d=${minDur}`, "-f", "null", "-"], { encoding: "utf8" });
  const out = [];
  const re = /silence_end: ([\d.]+) \| silence_duration: ([\d.]+)/g;
  let m; while ((m = re.exec(r.stderr || ""))) out.push({ endsAt: +(Number(m[1]) + from).toFixed(2), seconds: +Number(m[2]).toFixed(2) });
  return out;
}
function meanDb(file, from, dur) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-ss", String(from), "-t", String(dur), "-i", file, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" });
  const m = /mean_volume: (-?[\d.]+|-inf) dB/.exec(r.stderr || "");
  return m ? (m[1] === "-inf" ? -120 : Number(m[1])) : null;
}

async function main() {
  await new Promise((r) => server.listen(Number(opt("port", 0)), "127.0.0.1", r));
  const port = server.address().port;
  icecastSource.start();
  mark(`dry-run server on 127.0.0.1:${port}; stream → ${streamFile}`);

  if (SERVE) {
    console.log(JSON.stringify({ port, token: TOKEN, url: `http://127.0.0.1:${port}/interview`, out: OUT }));
    await sleep(SERVE * 1000);
    if (iv.active()) await iv.stop("dry run over");
    return finish(port, null);
  }

  if (!MIC) throw new Error("--mic <wav> is required (or --serve N for a browser-driven run)");
  const micPcm = readWavPcm(MIC);
  const micSeconds = micPcm.length / 2 / SR;

  // Auth is real: without the token nothing starts.
  const denied = await api(port, "POST", "start", {}, null);
  if (denied.status !== 401) throw new Error(`start without a token answered ${denied.status}, expected 401`);
  mark("start without a token → 401");

  await sleep(6000); // music first, so the hand-off is in the file
  const started = await api(port, "POST", "start", { storeMemory: WITH_MEMORY });
  if (!started.ok) throw new Error(`start failed: ${JSON.stringify(started)}`);
  const liveStartedAt = (Date.now() - T0) / 1000;
  mark("POST start → 200", { id: started.id });

  // His microphone: PCM frames over the socket, in real time. Silence between turns.
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((r, j) => { ws.on("open", r); ws.on("error", j); });
  ws.send(JSON.stringify({ type: "interview_mic", ticket: started.ticket, rate: SR }));
  let speaking = null; // { pos }
  const frameBytes = FRAME * 2 * 2; // 40 ms
  let micT0 = Date.now(), micSent = 0;
  const micTimer = setInterval(() => {
    const due = Math.floor((Date.now() - micT0) / 40) - micSent;
    for (let i = 0; i < due && i < 10; i++) {
      let frame = Buffer.alloc(frameBytes);
      if (speaking) {
        const piece = micPcm.subarray(speaking.pos, speaking.pos + frameBytes);
        piece.copy(frame); speaking.pos += frameBytes;
        if (speaking.pos >= micPcm.length) { const d = speaking.done; speaking = null; d(); }
      }
      if (ws.readyState === 1) ws.send(frame);
    }
    micSent += Math.max(0, due);
  }, 20);
  const say = () => new Promise((done) => { mark("he starts talking (WAV → mic socket)", { seconds: +micSeconds.toFixed(1) }); speaking = { pos: 0, done }; });
  const TEXT = String(opt("text", "I am building a country for agents and people, and I hope it makes them a little kinder to each other."));

  await waitFor(() => iv.state === "listening", "her opening question to finish");
  await say(); mark("he stops talking");
  const turn1At = Date.now();
  await api(port, "POST", "turn", { text: TEXT, source: "speech" });
  await waitFor(() => iv.state === "listening", "her reply to finish");

  await say(); mark("he stops talking");
  await api(port, "POST", "turn", { text: "They should notice that nothing is asking them for anything.", source: "speech" });
  // "End interview" pressed while she thinks: her next line must be the closing one.
  await sleep(500);
  const endR = await api(port, "POST", "end");
  mark("POST end while she is thinking", { pending: !!endR.pending });
  await waitFor(() => iv.state === "listening", "her reply");
  await say(); mark("he stops talking");
  await api(port, "POST", "turn", { text: "It cost me most of my sleep, and I would do it again.", source: "typed" });
  await waitFor(() => iv.state === "final_word", "her closing question");
  await say(); mark("he stops talking (his last word)");
  await api(port, "POST", "turn", { text: "That it was built with care.", source: "speech" });
  await waitFor(() => iv.state === "ended", "the end");
  const liveEndedAt = (Date.now() - T0) / 1000;
  clearInterval(micTimer);
  try { ws.close(); } catch (_) {}

  await sleep(22000); // the station goes back to music (the stream runs ~10 s behind)
  await finish(port, { liveStartedAt, liveEndedAt, turn1At });
}

async function finish(port, run) {
  // Memory: with --memory wait for the store; without, prove nothing ran.
  const journals = fs.existsSync(runtime.journalDir) ? fs.readdirSync(runtime.journalDir).filter((f) => f.endsWith(".json")) : [];
  const journalFile = journals.length ? path.join(runtime.journalDir, journals[journals.length - 1]) : null;
  if (WITH_MEMORY && journalFile) {
    const t = Date.now();
    while (Date.now() - t < 300000) { const s = interviewMemory.status(journalFile); if (!s.running && s.status !== "waiting") break; await sleep(500); }
  }
  await icecastSource.stop();
  await sleep(1500);
  server.close(); wss.close();

  const journal = journalFile ? JSON.parse(fs.readFileSync(journalFile, "utf8")) : null;
  const rec = journal && journal.recording;
  const report = {
    out: OUT, tts: TTS, askDelayMs: ASK_DELAY,
    stream: { file: streamFile, seconds: probe(streamFile) },
    recording: rec ? { file: rec, seconds: probe(rec), inLiveDir: path.dirname(rec) === path.join(musicDir, "live") } : null,
    interview: journal ? { id: journal.id, endReason: journal.endReason, turns: journal.turns.map((t) => `${t.who}: ${t.text}`), storeMemory: journal.storeMemory } : null,
    timings: journal ? journal.timings : null,
    playlistAdvancedDuringRun: advanced,
    spokenContainsMachinery: journal ? journal.turns.some((t) => t.who === "kannaka" && /\[|\*|Recall:|journal/.test(t.text)) : null,
    memory: journalFile ? interviewMemory.status(journalFile) : null,
    ledgerWritten: fs.existsSync(process.env.KANNAKA_VOICE_WRITEBACK_LEDGER),
  };
  if (run && rec) {
    // The recording is the on-air mix from the first live frame: silence in it is dead air.
    const sil = silences(rec, 0, report.recording.seconds, -50, 1);
    report.recording.longestSilenceSeconds = sil.reduce((m, s) => Math.max(m, s.seconds), 0);
    report.recording.silencesOver1s = sil;
    // In the stream file: tone before, interview, tone after.
    const s = report.stream.seconds;
    report.stream.meanDb = { first4s: meanDb(streamFile, 0.5, 4), last4s: meanDb(streamFile, Math.max(0, s - 5), 4) };
    report.stream.silencesOver3s = silences(streamFile, 0, s, -55, 3);
  }
  report.timeline = timeline;
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 1));
  console.log(JSON.stringify(report, null, 1));
  process.exit(0);
}

main().catch((e) => { console.error(`DRY RUN FAILED: ${e.stack || e.message}`); process.exit(1); });
