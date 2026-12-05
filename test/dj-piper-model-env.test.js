'use strict';
/**
 * dj-piper-model-env.test.js — DJ_PIPER_MODEL swaps the DJ's Piper model, and
 * the retired fine-tuned voice can never be loaded again.
 *
 * The DJ persona's Piper model lives in server/voice-personas.json; switching
 * it by editing a tracked file means a deploy for every A/B and every revert.
 * The env var is the lever: honored when the file exists, ignored with one
 * warning when it does not, and never applied to any persona but the DJ.
 *
 * 2026-12-05: Kannaka speaks with edge en-US-MichelleNeural; Piper (stock
 * en_US-amy-medium) is her fallback. The fine-tuned "kannaka-medium-*" models
 * were retired (trained on a third-party TTS service's output, which its terms
 * forbid) and are refused by name even when the file is installed.
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let failures = 0;
function test(name, fn) {
  try { fn(); console.log('  ok   ' + name); }
  catch (e) { failures++; console.error('  FAIL ' + name + '\n       ' + e.message); }
}

console.log('dj-piper-model-env');

const voices = fs.mkdtempSync(path.join(os.tmpdir(), 'piper-voices-'));
fs.writeFileSync(path.join(voices, 'en_US-lessac-medium.onnx'), 'not a real model');
fs.writeFileSync(path.join(voices, 'kannaka-medium-e7009.onnx'), 'a retired model that is still on disk');
const savedDir = process.env.PIPER_VOICES_DIR;
const savedModel = process.env.DJ_PIPER_MODEL;
process.env.PIPER_VOICES_DIR = voices;

const ve = require('../server/voice-engine');
const warnings = [];
const origWarn = console.warn;
console.warn = (m) => warnings.push(String(m));

try {
  const configured = ve.resolvePersona('dj').piper.model;

  test('without DJ_PIPER_MODEL the DJ keeps the configured model', () => {
    delete process.env.DJ_PIPER_MODEL;
    assert.strictEqual(ve.resolvePersona('dj').piper.model, configured);
    assert.strictEqual(warnings.length, 0);
  });

  test('DJ_PIPER_MODEL naming an installed voice is honored', () => {
    process.env.DJ_PIPER_MODEL = 'en_US-lessac-medium';
    assert.strictEqual(ve.resolvePersona('dj').piper.model, 'en_US-lessac-medium');
    assert.strictEqual(ve.resolvePersona().piper.model, 'en_US-lessac-medium', 'the implicit dj fallback too');
  });

  test('the override never touches the other personas', () => {
    process.env.DJ_PIPER_MODEL = 'en_US-lessac-medium';
    for (const name of ['oration', 'gossip', 'news']) {
      const p = ve.resolvePersona(name);
      if (p.piper) assert.notStrictEqual(p.piper.model, 'en_US-lessac-medium', name);
    }
  });

  test('a model that is not installed keeps the configured voice and warns once', () => {
    process.env.DJ_PIPER_MODEL = 'en_US-nobody-medium';
    assert.strictEqual(ve.resolvePersona('dj').piper.model, configured);
    assert.strictEqual(ve.resolvePersona('dj').piper.model, configured);
    const hits = warnings.filter((w) => w.includes('DJ_PIPER_MODEL=en_US-nobody-medium'));
    assert.strictEqual(hits.length, 1, `warned ${hits.length} times`);
    assert.ok(hits[0].includes(configured), 'the warning names the model that stays');
  });

  test('Kannaka speaks as edge Michelle first, with stock Piper behind it', () => {
    delete process.env.DJ_PIPER_MODEL;
    for (const name of ['dj', 'oration']) {
      const p = ve.resolvePersona(name);
      assert.strictEqual(p.edge.voice, 'en-US-MichelleNeural', name);
      assert.deepStrictEqual(p.engine, ['edge', 'piper'], name);
      assert.strictEqual(p.piper.model, 'en_US-amy-medium', name);
      assert.ok(!('pitch' in (p.dsp || {})), name + ' is not pitch-shifted');
    }
    assert.deepStrictEqual(ve.resolvePersona('dj').dsp, {}, 'the DJ voice is left natural');
  });

  test('no persona names a retired model', () => {
    for (const [name, p] of Object.entries(ve.loadPersonas())) {
      if (p && p.piper) assert.ok(!ve.piperModelRetired(p.piper.model), name);
    }
  });

  test('a retired model is refused even when its file is installed', () => {
    warnings.length = 0;
    process.env.DJ_PIPER_MODEL = 'kannaka-medium-e7009';
    assert.strictEqual(ve.resolvePersona('dj').piper.model, configured);
    assert.strictEqual(ve.resolvePersona('dj').piper.model, configured);
    const hits = warnings.filter((w) => w.includes('retired'));
    assert.strictEqual(hits.length, 1, `warned ${hits.length} times`);
    assert.strictEqual(ve.piperAvailable({ piper: { model: 'kannaka-medium-e7009' } }), false);
    assert.strictEqual(ve.piperModelRetired('kannaka-medium-e6710'), true);
    assert.strictEqual(ve.piperModelRetired('en_US-amy-medium'), false);
    process.env.DJ_PIPER_MODEL = 'en_US-lessac-medium';
  });

  test('the persona object is not mutated in place', () => {
    process.env.DJ_PIPER_MODEL = 'en_US-lessac-medium';
    ve.resolvePersona('dj');
    delete process.env.DJ_PIPER_MODEL;
    assert.strictEqual(ve.resolvePersona('dj').piper.model, configured);
  });
} finally {
  console.warn = origWarn;
  if (savedDir === undefined) delete process.env.PIPER_VOICES_DIR; else process.env.PIPER_VOICES_DIR = savedDir;
  if (savedModel === undefined) delete process.env.DJ_PIPER_MODEL; else process.env.DJ_PIPER_MODEL = savedModel;
  fs.rmSync(voices, { recursive: true, force: true });
}

if (failures) { console.error(`dj-piper-model-env: ${failures} failed`); process.exit(1); }
console.log('dj-piper-model-env: all passed');
