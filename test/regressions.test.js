import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizeOptions } from '../src/core/options.js';
import { HttpClient } from '../src/core/http.js';
import { Grabber, grab, grabUrl, discover } from '../src/core/crawler.js';
import { convertTarget, readTarget, targetLoaders } from '../src/core/target.js';
import { handleMcpMessage } from '../src/mcp/server.js';
import { makeGlb, parseGlb } from '../src/formats/glb.js';
import { convertModel, inspectBuffer } from '../src/formats/convert.js';
import { parsePly } from '../src/formats/ply.js';
import { buildMeshGlb } from '../src/formats/mesh.js';
import { gltfToGlb } from '../src/formats/gltf.js';
import { parseArgs } from '../src/cli.js';
import { route, withServer, withTempDir } from './helpers.js';

test('option normalization honors small caps, validates regexes, and is idempotent', () => {
  assert.equal(normalizeOptions({ maxBytes: 10 }).maxBytes, 10);
  assert.equal(normalizeOptions({ maxTextBytes: 10 }).maxTextBytes, 10);
  const once = normalizeOptions({ include: ['a+', 'b+'] });
  const twice = normalizeOptions(once);
  assert.deepEqual(twice.include.map((re) => re.source), ['a+', 'b+']);
  assert.throws(() => normalizeOptions({ include: ['['] }), (error) => error.code === 'invalid_option');
});

test('CLI repeated filters and negated boolean values retain their meaning', () => {
  const parsed = parseArgs(['grab', 'https://example.test', '--include', 'a', '--include', 'b', '--no-robots=false']);
  assert.deepEqual(parsed.options.include, ['a', 'b']);
  assert.equal(parsed.options.respectRobots, true);
  assert.equal(parseArgs(['grab', 'https://example.test', '--dry-run=false']).options.dryRun, false);
});

test('MCP malformed messages return JSON-RPC errors instead of throwing', async () => {
  const messages = [
    'null',
    '[]',
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 4 }),
    JSON.stringify({ jsonrpc: '2.0', id: 2 }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_formats', arguments: 'bad' } }),
  ];
  const lines = [];
  for (const message of messages) await handleMcpMessage(message, (line) => lines.push(JSON.parse(line)));
  assert.equal(lines.length, messages.length);
  assert.ok(lines.slice(0, 4).every((line) => line.error?.code === -32600));
  assert.equal(lines[4].error?.code, -32602);
});

test('GLB inspection rejects malformed glTF collections with FormatError codes', () => {
  for (const field of ['meshes', 'images']) {
    assert.throws(() => parseGlb(makeGlb({ asset: { version: '2.0' }, [field]: {} })), (error) => error.code === 'invalid_gltf_structure');
  }
  assert.throws(() => parseGlb(makeGlb(null)), (error) => error.code === 'invalid_gltf_json');
});

test('glTF packing rebases views across multiple aligned buffers', async () => {
  const json = {
    asset: { version: '2.0' },
    buffers: [{ uri: 'a.bin', byteLength: 3 }, { uri: 'b.bin', byteLength: 5 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 3 },
      { buffer: 1, byteOffset: 1, byteLength: 2 },
    ],
  };
  const result = await gltfToGlb(Buffer.from(JSON.stringify(json)), 'https://models.test/a.gltf', {
    loadBuffer: async (url) => ({ buffer: url.endsWith('a.bin') ? Buffer.from([1, 2, 3]) : Buffer.from([4, 5, 6, 7, 8]) }),
  });
  const parsed = parseGlb(result.glb);
  assert.equal(parsed.json.bufferViews[0].byteOffset, 0);
  assert.equal(parsed.json.bufferViews[1].byteOffset, 5);
  assert.deepEqual([...parsed.bin.subarray(5, 7)], [5, 6]);
  assert.equal(parsed.json.buffers[0].byteLength, 9);
  assert.equal(result.dependencies.length, 2);
});

test('remote glTF loaders reject file dependencies before reading them', async () => {
  let called = false;
  const loaders = targetLoaders('https://models.test/a.gltf', {
    isAllowed: async () => { called = true; return true; },
    getBuffer: async () => { called = true; throw new Error('should not be called'); },
  });
  await assert.rejects(loaders.loadBuffer('file:///etc/passwd'), (error) => error.code === 'dependency_scheme_blocked');
  assert.equal(called, false);
  await assert.rejects(gltfToGlb(Buffer.from(JSON.stringify({
    asset: { version: '2.0' }, buffers: [{ uri: 'file:///etc/passwd', byteLength: 4 }],
  })), 'https://models.test/a.gltf', {
    loadBuffer: async () => { called = true; return { buffer: Buffer.alloc(4) }; },
  }), (error) => error.code === 'dependency_scheme_blocked');
  assert.equal(called, false);
});

test('local glTF conversion can use a local buffer dependency', async () => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, 'model.gltf');
    const output = path.join(dir, 'model.glb');
    await writeFile(path.join(dir, 'mesh.bin'), Buffer.from([1, 2, 3, 4]));
    await writeFile(input, JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri: 'mesh.bin', byteLength: 4 }] }));
    const result = await convertTarget(input, output, { respectRobots: false });
    assert.equal(result.ok, true);
    assert.equal(parseGlb(await readFile(output)).json.buffers[0].byteLength, 4);
  });
});

test('content magic overrides a misleading model suffix and invalid OBJ has a code', async () => {
  const glb = makeGlb({ asset: { version: '2.0' }, meshes: [] });
  const converted = await convertModel(glb, 'https://models.test/wrong.obj', { format: 'obj' });
  assert.equal(converted.alreadyGlb, true);
  await assert.rejects(convertModel(Buffer.from('not an OBJ'), 'https://models.test/bad.obj', { format: 'obj' }), (error) => error.code === 'invalid_obj');
});

test('target and direct URL 404s are unsuccessful and retain manifest evidence', async () => {
  await withTempDir(async (outDir) => {
    await withServer({
      '/': route('text/plain', 'missing', { status: 404 }),
      '/missing.glb': route('model/gltf-binary', 'missing', { status: 404 }),
    }, async (base) => {
      const page = await grab(base, { outDir, retries: 0, respectRobots: false });
      assert.equal(page.ok, false);
      assert.equal(page.error.code, 'http_404');
      const direct = await grabUrl(`${base}/missing.glb`, { outDir, retries: 0, respectRobots: false });
      assert.equal(direct.ok, false);
      assert.equal(direct.error.code, 'http_404');
      const planned = await discover(base, { outDir, retries: 0, respectRobots: false });
      assert.equal(planned.ok, false);
      const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8'));
      assert.equal(manifest.ok, false);
    });
  });
});

test('sameDomain blocks a cross-origin redirect before the secret is fetched', async () => {
  let secretHits = 0;
  await withServer({ '/secret.txt': route('text/plain', () => { secretHits++; return 'secret'; }) }, async (otherBase) => {
    await withServer({ '/redirect': { redirect: () => `${otherBase}/secret.txt` } }, async (base) => {
      const client = new HttpClient(normalizeOptions({ sameDomain: true, respectRobots: false, retries: 0 }));
      await assert.rejects(client.getBuffer(`${base}/redirect`), (error) => error.code === 'redirect_blocked');
      assert.equal(secretHits, 0);
    });
  });
});

test('same-origin redirects still work and report their final URL', async () => {
  await withServer({
    '/start': { redirect: '/final.txt' },
    '/final.txt': route('text/plain', 'done'),
  }, async (base) => {
    const client = new HttpClient(normalizeOptions({ sameDomain: true, respectRobots: false, retries: 0 }));
    const response = await client.getText(`${base}/start`);
    assert.equal(response.text, 'done');
    assert.equal(response.finalUrl, `${base}/final.txt`);
  });
});

test('HTTP byte caps reject oversized bodies without retrying', async () => {
  let hits = 0;
  await withServer({ '/large.txt': route('text/plain', () => { hits++; return 'x'.repeat(30); }) }, async (base) => {
    const client = new HttpClient(normalizeOptions({ maxBytes: 10, respectRobots: false, retries: 3 }));
    await assert.rejects(client.getBuffer(`${base}/large.txt`), (error) => error.code === 'too_large');
    assert.equal(hits, 1);
  });
});

test('malformed manifest collections do not crash discovery', async () => {
  await withServer({
    '/': route('text/html', '<script src="/bad.json"></script>'),
    '/bad.json': route('application/json', '{"asset":{"version":"2.0"},"buffers":{}}'),
  }, async (base) => {
    const result = await discover(base, { retries: 0, respectRobots: false });
    assert.equal(result.ok, true);
    assert.ok(result.data.assets.some((asset) => asset.url.endsWith('/bad.json')));
  });
});

test('MCP notifications without IDs are ignored', async () => {
  let responses = 0;
  await handleMcpMessage(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), () => { responses++; });
  assert.equal(responses, 0);
});

test('remote glTF conversion cannot read a file URI dependency', async () => {
  await withTempDir(async (dir) => {
    await withServer({
      '/bad.gltf': route('model/gltf+json', JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri: 'file:///etc/passwd', byteLength: 4 }] })),
    }, async (base) => {
      await assert.rejects(
        convertTarget(`${base}/bad.gltf`, path.join(dir, 'bad.glb'), { respectRobots: false, retries: 0 }),
        (error) => error.code === 'dependency_scheme_blocked',
      );
    });
  });
});

test('serialized options preserve regex semantics when reused', () => {
  const grabber = new Grabber({ include: ['a+'], exclude: [/b+/i] });
  const reused = normalizeOptions(grabber.safeOptions());
  assert.deepEqual(reused.include.map((re) => re.source), ['a+']);
  assert.deepEqual(reused.exclude.map((re) => re.source), ['b+']);
});

test('non-finite mesh coordinates are rejected instead of emitted as invalid GLB', async () => {
  const input = Buffer.from('v 0 0 0\nv NaN 0 0\nv 0 1 0\nf 1 2 3\n');
  await assert.rejects(convertModel(input, 'https://models.test/nan.obj', { format: 'obj' }), (error) => error.code === 'invalid_obj');
  assert.throws(() => buildMeshGlb({
    primitives: [{ attributes: { POSITION: [0, 0, 0, 1, 0, 0, 0, 1, 0] }, indices: [0, 1, 99] }],
  }), (error) => error.code === 'invalid_mesh');
});

test('invalid buffers and malformed PLY have coded public errors', async () => {
  assert.throws(() => parseGlb(null), (error) => error.code === 'invalid_buffer');
  await assert.rejects(gltfToGlb(null, 'https://models.test/a.gltf'), (error) => error.code === 'invalid_buffer');
  assert.throws(() => parsePly(Buffer.from('not ply')), (error) => error.code === 'invalid_ply');
  const inspected = await inspectBuffer(null);
  assert.equal(inspected.error.code, 'invalid_buffer');
});

test('local target byte caps are checked before conversion', async () => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, 'large.obj');
    await writeFile(input, 'x'.repeat(20));
    await assert.rejects(readTarget(input, { maxBytes: 10 }), (error) => error.code === 'too_large');
  });
});

test('local glTF dependency byte caps are enforced', async () => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, 'model.gltf');
    const output = path.join(dir, 'model.glb');
    await writeFile(path.join(dir, 'mesh.bin'), Buffer.alloc(300));
    await writeFile(input, JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri: 'mesh.bin', byteLength: 300 }] }));
    await assert.rejects(convertTarget(input, output, { maxBytes: 200, respectRobots: false }), (error) => error.code === 'too_large');
  });
});

test('MCP rejects malformed options before starting a tool', async () => {
  const lines = [];
  await handleMcpMessage(JSON.stringify({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'grab_assets', arguments: { url: 'http://127.0.0.1:1', options: 'bad' } },
  }), (line) => lines.push(JSON.parse(line)));
  assert.equal(lines[0].result.isError, true);
  assert.equal(lines[0].result.structuredContent.error.code, 'invalid_option');
});

test('direct HTTP requests enforce initial URL policy', async () => {
  let hits = 0;
  await withServer({ '/private.txt': route('text/plain', () => { hits++; return 'secret'; }) }, async (base) => {
    const client = new HttpClient(normalizeOptions({ exclude: ['private'], respectRobots: false, retries: 0 }));
    await assert.rejects(client.getBuffer(`${base}/private.txt`), (error) => error.code === 'blocked_by_policy');
    assert.equal(hits, 0);
    await assert.rejects(client.getBuffer('not a URL'), (error) => error.code === 'invalid_url');
  });
});
