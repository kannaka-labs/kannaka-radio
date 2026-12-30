'use strict';
// Every tracked figure file is left out of `git archive` (.gitattributes), so a
// copy made for tests or a build elsewhere does not carry it. Names only: no
// figure file is opened.
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const git = (args, input) => spawnSync('git', args, { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', input, maxBuffer: 1 << 26 });
const tracked = git(['ls-files', '-z']);
if (tracked.status !== 0 || !tracked.stdout) {
  console.log('figure-files-not-copied.test.js: skipped (not a git checkout)');
} else {
  const isFigure = (f) => /^workspace\/models\/|\.(glb|gltf|vrm|fbx|blend|obj|stl|npz)$/i.test(f);
  // Names that are not there yet are held to the same rule.
  const figures = [...tracked.stdout.split('\0').filter(isFigure), 'workspace/models/a/b.bin', 'elsewhere/new.GLB', 'new.npz'];
  const out = git(['check-attr', '-z', '--stdin', 'export-ignore'], figures.join('\0') + '\0').stdout.split('\0');
  const copied = figures.filter((f, i) => out[i * 3] !== f || out[i * 3 + 2] !== 'set');
  assert.deepStrictEqual(copied, [], 'these would go along in a copy');
  console.log(`figure-files-not-copied.test.js: ${figures.length - 3} tracked files stay behind`);
}
