import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { withServer, route } from './helpers.js';
import { parseArgs } from '../src/cli.js';

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve('src/cli.js'), ...args]);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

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

test('CLI --header parses repeatable name: value headers', () => {
  const { options } = parseArgs(['grab', 'https://inbox.test', '--header', 'Cookie: mailbox=abc; theme=dark', '--header', 'X-Test: 1']);
  assert.deepEqual(options.headers, { Cookie: 'mailbox=abc; theme=dark', 'X-Test': '1' });
  assert.throws(() => parseArgs(['grab', 'https://x.test', '--header', 'NoColonHere']), /Invalid --header/);
});

test('CLI discover prints discovered assets without --json', async () => {
  const routes = {
    '/': route('text/html', '<a href="/welcome.eml" download>message</a>'),
    '/welcome.eml': route('message/rfc822', 'From: a@example.test\r\nSubject: hi\r\n\r\nbody'),
  };
  await withServer(routes, async (base) => {
    const { status, stdout, stderr } = await runCli(['discover', `${base}/`, '--no-robots', '--retries', '0']);
    assert.equal(status, 0, stderr);
    assert.match(stdout, /email/);
    assert.match(stdout, /welcome\.eml/);
    assert.doesNotMatch(stdout, /undefined/);
  });
});
