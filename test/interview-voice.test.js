'use strict';

// interview-voice.test.js — her voice in the live interview: the Edge voice
// en-US-MichelleNeural first, her Piper voice (the DJ persona) when edge-tts
// fails or is late, and no other voice on the station moved by it.

const assert = require('assert');
const path = require('path');
const os = require('os');
const { createInterviewSynth, voiceConfig, edgePersona, piperFallback, DEFAULT_EDGE_VOICE } = require('../server/lib/interview-voice');

let failed = 0;
async function run(name, fn) { try { await fn(); console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}: ${e.stack || e.message}`); failed++; } }
const tick = () => new Promise((r) => setImmediate(r));

function world(behaviour, env = {}) {
  const w = { calls: [], timers: [], now: 1000, logs: [] };
  const voiceEngine = {
    synthesize(opts, cb) {
      const kind = opts.personaDef ? opts.personaDef.engine[0] : 'piper';
      w.calls.push({ kind, opts });
      const b = behaviour[kind];
      if (b === 'ok') setImmediate(() => cb(null, opts.outPath, kind));
      else if (b === 'fail') setImmediate(() => cb(new Error(`${kind} is down`)));
      else w[`${kind}Cb`] = cb; // 'hang': the test finishes it by hand
    },
  };
  w.synth = createInterviewSynth({
    voiceEngine, voiceDir: path.join(os.tmpdir(), 'iv-voice-test'), env,
    decode: (file, cb) => cb(null, Object.assign(new Int16Array(10), { file })),
    now: () => w.now, log: (m) => w.logs.push(m),
    setTimeout: (fn, ms) => { const t = { fn, ms }; w.timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; },
  });
  return w;
}

(async () => {
  console.log('interview-voice.test.js');

  await run('the default is the Edge voice en-US-MichelleNeural, with a short timeout and Piper behind it', () => {
    const c = voiceConfig({});
    assert.strictEqual(c.engine, 'edge');
    assert.strictEqual(c.edgeVoice, 'en-US-MichelleNeural');
    assert.strictEqual(DEFAULT_EDGE_VOICE, 'en-US-MichelleNeural');
    assert.ok(c.edgeTimeoutMs > 0 && c.edgeTimeoutMs <= 6000);
    assert.strictEqual(c.fallbackPersona, 'dj');
    assert.strictEqual(voiceConfig({ INTERVIEW_EDGE_VOICE: 'en-GB-SoniaNeural' }).edgeVoice, 'en-GB-SoniaNeural');
    assert.strictEqual(voiceConfig({ INTERVIEW_EDGE_VOICE: 'x; rm -rf /' }).edgeVoice, 'en-US-MichelleNeural', 'a malformed name never reaches a command line');
    assert.strictEqual(voiceConfig({ INTERVIEW_VOICE: 'piper' }).engine, 'piper');
  });

  await run('the interview voice is its own setting: no persona of the station is changed or added', () => {
    const personas = require('../server/voice-personas.json');
    assert.ok(!('interview' in personas));
    const p = edgePersona(voiceConfig({}));
    assert.deepStrictEqual(p.engine, ['edge']);
    assert.deepStrictEqual(p.dsp, {}, 'no DSP of its own: only the station loudness pass');
    // voice-engine uses a handed-in persona as given, and its loudness target is the station's.
    const ve = require('../server/voice-engine');
    assert.strictEqual(ve.loudnormEnabled(p.dsp), true);
    assert.strictEqual(ve.loudnessTarget(p.dsp).i, -18);
    assert.strictEqual(ve.resolvePersona('dj').edge.voice, personas.dj.edge.voice);
    // The fallback is Piper only (never edge-tts a second time), with the DJ persona's Piper model.
    const f = piperFallback(ve, voiceConfig({})).personaDef;
    assert.deepStrictEqual(f.engine, ['piper']);
    assert.strictEqual(f.piper.model, ve.resolvePersona('dj').piper.model);
    assert.ok(!/^kannaka-medium/i.test(f.piper.model), 'never a retired voice');
  });

  await run('edge-tts works: one Edge render, in the Michelle voice, no Piper', async () => {
    const w = world({ edge: 'ok', piper: 'ok' });
    const r = await w.synth('A sentence of hers.');
    assert.strictEqual(r.engine, 'edge');
    assert.strictEqual(w.calls.length, 1);
    assert.strictEqual(w.calls[0].opts.personaDef.edge.voice, 'en-US-MichelleNeural');
    assert.strictEqual(w.calls[0].opts.text, 'A sentence of hers.');
    assert.strictEqual(w.synth.stats.edge, 1);
    assert.strictEqual(w.timers[0].cleared, true);
  });

  await run('edge-tts fails: the same sentence in her Piper voice, at once, and Piper for a while after', async () => {
    const w = world({ edge: 'fail', piper: 'ok' });
    const r = await w.synth('First.');
    assert.strictEqual(r.engine, 'piper');
    assert.strictEqual(r.fallback, 'failed');
    assert.deepStrictEqual(w.calls.map((c) => c.kind), ['edge', 'piper']);
    assert.strictEqual(w.calls[1].opts.persona, 'dj');
    assert.ok(/edge-tts failed/.test(w.logs[0]));
    const r2 = await w.synth('Second.');
    assert.strictEqual(r2.engine, 'piper');
    assert.deepStrictEqual(w.calls.map((c) => c.kind), ['edge', 'piper', 'piper'], 'no second wait on a broken edge-tts');
    w.now += 61000;
    await w.synth('Third.');
    assert.strictEqual(w.calls[w.calls.length - 2].kind, 'edge', 'edge-tts is tried again after the rest');
  });

  await run('edge-tts is late: Piper starts at the timeout; whichever lands first is spoken, once', async () => {
    const w = world({ edge: 'hang', piper: 'hang' });
    const p = w.synth('A slow one.');
    await tick();
    assert.deepStrictEqual(w.calls.map((c) => c.kind), ['edge']);
    w.timers[0].fn();                                   // the timeout fires
    await tick();
    assert.deepStrictEqual(w.calls.map((c) => c.kind), ['edge', 'piper']);
    w.piperCb(null, w.calls[1].opts.outPath, 'piper');
    const r = await p;
    assert.strictEqual(r.engine, 'piper');
    w.edgeCb(null, w.calls[0].opts.outPath, 'edge');    // the late one is thrown away
    await tick();
    assert.strictEqual(w.synth.stats.edgeLate, 1);
    assert.strictEqual(w.synth.stats.edge, 0);

    const w2 = world({ edge: 'hang', piper: 'hang' });
    const p2 = w2.synth('Another slow one.');
    await tick(); w2.timers[0].fn(); await tick();
    w2.edgeCb(null, w2.calls[0].opts.outPath, 'edge');  // Edge lands before Piper after all
    assert.strictEqual((await p2).engine, 'edge');
  });

  await run('both fail: the sentence fails (the turn machine then leaves it unspoken and says so)', async () => {
    const w = world({ edge: 'fail', piper: 'fail' });
    await assert.rejects(w.synth('Nothing works.'), /piper is down/);
  });

  await run('INTERVIEW_VOICE=piper skips Edge altogether', async () => {
    const w = world({ edge: 'ok', piper: 'ok' }, { INTERVIEW_VOICE: 'piper' });
    assert.strictEqual((await w.synth('Hers.')).engine, 'piper');
    assert.deepStrictEqual(w.calls.map((c) => c.kind), ['piper']);
  });

  if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
  console.log('\nall passed');
})();
