/**
 * live-broadcast.js — Live mic capture handling, ffmpeg conversion, chunk management.
 */

const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { HEAR_TIMEOUT_MS, hearFailure } = require("./lib/hear");

class LiveBroadcast {
  /**
   * @param {object} opts
   * @param {string}   opts.chunksDir — directory for chunk files
   * @param {string}   opts.kannakabin — path to kannaka.exe
   * @param {function} opts.broadcast — broadcasts WS message to all clients
   * @param {function} opts.getCurrentTrackIdx — returns current track index
   * @param {function} opts.setTrackIdx — sets track index for resume
   * @param {function} opts.onStop — called when live stops (to resume perception/playlist)
   * @param {function} opts.onStart — called when live starts (to stop perception loop)
   */
  constructor(opts) {
    this._chunksDir = opts.chunksDir;
    this._kannakabin = opts.kannakabin;
    this._broadcast = opts.broadcast;
    this._getCurrentTrackIdx = opts.getCurrentTrackIdx;
    this._setTrackIdx = opts.setTrackIdx;
    this._onStop = opts.onStop;
    this._onStart = opts.onStart;

    this._musicDir = opts.musicDir || null;

    this.state = {
      active: false,
      startedAt: null,
      lastChunkAt: null,
      chunkCount: 0,
      savedTrackIdx: -1,
      clients: new Set(),
      recording: false,
    };

    this._chunkFiles = [];
    // Auto-stop after this many ms of chunk-silence. Browsers send mic
    // chunks ~every second; 5 minutes is well past any normal hiccup.
    // Without this, a closed browser tab leaves the radio thinking it's
    // live forever (which silences voice DJ + peace orations).
    this._idleTimeoutMs = 5 * 60 * 1000;
    this._idleCheckInterval = null;

    // Ensure chunks directory exists
    if (!fs.existsSync(this._chunksDir)) fs.mkdirSync(this._chunksDir, { recursive: true });
  }

  // ── Public API ────────────────────────────────────────────

  start() {
    if (this.state.active) return;
    this.state.active = true;
    this.state.startedAt = Date.now();
    this.state.lastChunkAt = Date.now();
    this.state.chunkCount = 0;
    this.state.savedTrackIdx = this._getCurrentTrackIdx();
    if (this.state.recording) this._rawChunks = [];
    if (this._onStart) this._onStart();
    // Watchdog: every 30s, check whether chunks have been arriving. If
    // the client closed its tab without calling /api/live/stop we'd
    // otherwise stay "live" indefinitely — and that silences orations.
    if (this._idleCheckInterval) clearInterval(this._idleCheckInterval);
    this._idleCheckInterval = setInterval(() => this._idleCheck(), 30000);
    console.log(`\n\uD83D\uDD34 LIVE \u2014 Broadcasting started`);
    this._broadcastStatus();
  }

  _idleCheck() {
    if (!this.state.active) return;
    const idleMs = Date.now() - (this.state.lastChunkAt || this.state.startedAt || Date.now());
    if (idleMs >= this._idleTimeoutMs) {
      console.log(`\u23F9 LIVE auto-stop: no chunks for ${(idleMs / 1000).toFixed(0)}s (watchdog)`);
      this.stop();
    }
  }

  stop() {
    if (!this.state.active) return;
    this.state.active = false;
    const duration = Date.now() - this.state.startedAt;
    this.state.startedAt = null;
    this.state.lastChunkAt = null;
    this.state.clients.clear();
    if (this._idleCheckInterval) {
      clearInterval(this._idleCheckInterval);
      this._idleCheckInterval = null;
    }
    console.log(`\n\u23F9 LIVE ended \u2014 ${this.state.chunkCount} chunks, ${(duration / 1000).toFixed(0)}s`);

    // If recording was active, save the session
    if (this.state.recording) {
      this._saveRecording();
      this.state.recording = false;
    }

    // Resume playlist from saved position
    if (this.state.savedTrackIdx >= 0) {
      this._setTrackIdx(this.state.savedTrackIdx);
    }

    if (this._onStop) this._onStop();
    this._broadcastStatus();
  }

  /**
   * The live interview feeds its microphone through its own mixer, not
   * handleChunk; this keeps the idle watchdog above from ending a live
   * session whose audio is arriving by that path.
   */
  /**
   * What the live session is, for the web player's now-playing while live
   * ({ title, subtitle }); null goes back to the plain "LIVE".
   */
  setLabel(label) {
    this.label = label && label.title ? { title: String(label.title), subtitle: String(label.subtitle || "") } : null;
  }

  touch() {
    if (this.state.active) this.state.lastChunkAt = Date.now();
  }

  startRecording() {
    this.state.recording = true;
    this._rawChunks = [];
    console.log(`\u23FA Recording enabled for live session`);
  }

  stopRecording() {
    if (!this.state.recording) return;
    this.state.recording = false;
    this._saveRecording();
    console.log(`\u23F9 Recording stopped`);
  }

  handleChunk(ws, message) {
    if (!this.state.active) {
      // Auto-start live mode when first audio chunk arrives
      this.start();
    }
    this.state.clients.add(ws);
    this.state.chunkCount++;
    this.state.lastChunkAt = Date.now();

    // Skip tiny chunks (WebSocket control frames or empty blobs)
    if (message.length < 100) return;

    console.log(`\uD83C\uDF99 Live chunk #${this.state.chunkCount}: ${message.length} bytes`);

    // Save raw audio blob ONLY while actually recording. The old
    // `|| this._rawChunks` guard was a permanent memory leak: _saveRecording
    // leaves `_rawChunks = []` (truthy) after a save, so every later
    // NON-recording session kept copying each ~1/sec mic chunk into the array
    // for the life of the process (hundreds of MB on a long live stream that
    // is never saved). _rawChunks is now nulled after save so this can't latch.
    if (this.state.recording) {
      if (!this._rawChunks) this._rawChunks = [];
      this._rawChunks.push(Buffer.from(message));
    }

    this._convertToWav(message, (err, wavPath) => {
      if (err) {
        // Don't log every failed conversion — many chunks are partial
        return;
      }

      // Broadcast new chunk to all clients
      this._broadcast({
        type: 'new_chunk',
        path: wavPath,
        timestamp: new Date().toISOString(),
        chunkNumber: this.state.chunkCount,
      });

      // Process through kannaka-ear for live perception
      execFile(this._kannakabin, ["hear", wavPath], { timeout: HEAR_TIMEOUT_MS }, (hearErr, stdout) => {
        if (hearErr) console.warn(hearFailure(hearErr, "live chunk"));
        if (!hearErr && stdout) {
          console.log(`   \uD83D\uDC41 Live perception generated`);
          this._broadcast({
            type: "live_perception",
            text: stdout.trim().split('\n').slice(0, 3).join(' '),
            timestamp: new Date().toISOString(),
            chunkNumber: this.state.chunkCount,
          });
        }
      });
    });
  }

  getStatus() {
    return {
      active: this.state.active,
      startedAt: this.state.startedAt,
      chunkCount: this.state.chunkCount,
      duration: this.state.startedAt ? Date.now() - this.state.startedAt : 0,
      recording: this.state.recording,
    };
  }

  cleanup() {
    this.state.clients.clear();
    this._chunkFiles = [];
  }

  // ── Internal ──────────────────────────────────────────────

  _broadcastStatus() {
    this._broadcast({
      type: "live_status",
      active: this.state.active,
      startedAt: this.state.startedAt,
      chunkCount: this.state.chunkCount,
      title: this.label ? this.label.title : undefined,
      subtitle: this.label ? this.label.subtitle : undefined,
    });
  }

  _cleanupChunks() {
    if (this._chunkFiles.length > 10) {
      const toDelete = this._chunkFiles.slice(0, -10);
      toDelete.forEach(fp => {
        try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch {}
      });
      this._chunkFiles = this._chunkFiles.slice(-10);
    }
  }

  _saveRecording() {
    const rawChunks = this._rawChunks || [];
    // Null (not []): a truthy empty array would re-arm the accumulation leak in
    // handleChunk for the next non-recording session.
    this._rawChunks = null;

    if (rawChunks.length === 0) {
      console.log(`   No audio data to save for recording`);
      return;
    }

    // Determine output directory
    const liveDir = this._musicDir ? path.join(this._musicDir, 'live') : path.join(this._chunksDir, '..', 'music', 'live');
    if (!fs.existsSync(liveDir)) fs.mkdirSync(liveDir, { recursive: true });

    const timestamp = Date.now();
    const rawFile = path.join(this._chunksDir, `raw_${timestamp}.webm`);
    const outputFile = path.join(liveDir, `live_${timestamp}_session.mp3`);

    // Concatenate all raw audio buffers into a single webm file
    const combined = Buffer.concat(rawChunks);
    console.log(`   Saving recording: ${rawChunks.length} chunks, ${(combined.length / 1024).toFixed(0)}KB raw audio`);

    fs.writeFileSync(rawFile, combined);

    // Convert the complete webm to mp3 via ffmpeg
    execFile("ffmpeg", [
      "-i", rawFile,
      "-ac", "1", "-ar", "44100", "-b:a", "192k",
      "-y", outputFile
    ], { timeout: 120000 }, (err) => {
      // Clean up raw file
      try { fs.unlinkSync(rawFile); } catch {}

      if (err) {
        console.error(`   Failed to save recording: ${err.message}`);
        return;
      }
      console.log(`   Live recording saved: ${path.basename(outputFile)}`);
    });
  }

  _convertToWav(inputBuffer, callback) {
    const timestamp = Date.now();
    const tempInput = path.join(this._chunksDir, `temp_${timestamp}.webm`);
    const outputPath = path.join(this._chunksDir, `chunk_${timestamp}.wav`);

    fs.writeFile(tempInput, inputBuffer, (err) => {
      if (err) return callback(err);
      execFile("ffmpeg", ["-i", tempInput, "-ar", "22050", "-ac", "1", "-y", outputPath], (error) => {
        try { fs.unlinkSync(tempInput); } catch {}
        if (error) return callback(error);
        console.log(`   Converted chunk: ${path.basename(outputPath)}`);
        this._chunkFiles.push(outputPath);
        this._cleanupChunks();
        // Write latest chunk path
        fs.writeFile(path.join(this._chunksDir, 'latest.txt'), outputPath, () => {});
        callback(null, outputPath);
      });
    });
  }
}

module.exports = { LiveBroadcast };
