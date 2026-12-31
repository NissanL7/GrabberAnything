import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

test('CLI convert honors an explicit -o destination', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'grabberanything-cli-'));
  try {
    const input = path.join(dir, 'triangle.obj');
    const output = path.join(dir, 'nested', 'custom.glb');
    await writeFile(input, 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
    const result = spawnSync(process.execPath, [path.resolve('src/cli.js'), 'convert', input, '-o', output, '--json'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const evidence = JSON.parse(result.stdout);
    assert.equal(evidence.data.outputPath, output);
    assert.ok((await readFile(output)).length > 12);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
