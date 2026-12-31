import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { extractHtmlAssets, extractManifestAssets } from '../src/discovery/extract.js';
import { Grabber, grab, discover } from '../src/core/crawler.js';
import { makeGlb } from '../src/formats/glb.js';
import { handleMcpMessage } from '../src/mcp/server.js';
import { route, withServer, withTempDir } from './helpers.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9wAAAAABJRU5ErkJggg==', 'base64');

test('embedded viewer JSON exposes opaque geometry without turning page links into assets', () => {
  const payload = {
    files: [{ osgjsUrl: 'https://media.test/models/u/v/files/f/file.binz' }],
    textures: [{ url: 'https://media.test/textures/pixel.png' }],
  };
  const result = extractHtmlAssets(
    `<div id="js-dom-data-prefetched-data"><!--${JSON.stringify(payload)}--></div><a href="/about">About</a>`,
    'https://sketchfab.test/models/u/embed',
    { crawlPages: true },
  );
  const urls = result.assets.map((asset) => asset.url);
  assert.ok(urls.includes('https://media.test/models/u/v/files/f/file.binz'));
  assert.ok(urls.includes('https://media.test/textures/pixel.png'));
  assert.ok(!urls.includes('https://sketchfab.test/about'));
  assert.ok(result.pages.some((page) => page.url === 'https://sketchfab.test/about'));
});

test('manifest URL fields retain extensionless opaque resources', () => {
  const result = extractManifestAssets(JSON.stringify({
    files: [{ osgjsUrl: '/geometry/123' }],
    description: 'not a resource URL',
  }), 'https://sketchfab.test/models/u/embed', 'json');
  assert.deepEqual(result.map((asset) => asset.url), ['https://sketchfab.test/geometry/123']);
  assert.equal(result[0].format, 'unknown');
});

test('grab preserves embedded .binz bytes and reports that GLB conversion is unsupported', async () => {
  const geometry = Buffer.from([9, 10, 69, 74, 0, 1, 2]);
  await withTempDir(async (outDir) => {
    await withServer({
      '/embed': route('text/html', `<div class="dom-data-container" id="js-dom-data-prefetched-data"><!--${JSON.stringify({ files: [{ osgjsUrl: '/geometry/file.binz' }], textures: [{ url: '/textures/pixel.png' }] })}--></div>`),
      '/geometry/file.binz': route('application/octet-stream', geometry),
      '/textures/pixel.png': route('image/png', PNG),
    }, async (base) => {
      const result = await grab(`${base}/embed`, { outDir, retries: 0, respectRobots: false });
      assert.equal(result.ok, true);
      const discovered = result.data.discovered.find((asset) => asset.url.endsWith('/file.binz'));
      assert.equal(discovered.format, 'binz');
      const asset = result.data.assets.find((item) => item.url.endsWith('/file.binz'));
      assert.equal(asset.status, 'downloaded');
      assert.equal(asset.outputFormat, 'binz');
      assert.ok(asset.limitations.some((item) => item.code === 'unsupported_model_format'));
      assert.deepEqual(await readFile(path.join(outDir, asset.path)), geometry);
      assert.ok(!result.data.assets.some((item) => item.path?.endsWith('.glb')));
    });
  });
});

test('WAF challenges and empty successful target pages are explicit failures', async () => {
  let challengeHits = 0;
  await withTempDir(async (outDir) => {
    await withServer({
      '/waf': route('text/html', () => { challengeHits++; return ''; }, { status: 202, headers: { 'x-amzn-waf-action': 'challenge' } }),
      '/empty': route('text/html', ''),
    }, async (base) => {
      const challenged = await grab(`${base}/waf`, { outDir, retries: 3, respectRobots: false });
      assert.equal(challenged.ok, false);
      assert.equal(challenged.error.code, 'waf_challenge');
      assert.equal(challengeHits, 1, 'challenges must not be retried');
      const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8'));
      assert.equal(manifest.ok, false);
      assert.equal(manifest.error.code, 'waf_challenge');

      const empty = await discover(`${base}/empty`, { outDir, retries: 0, respectRobots: false });
      assert.equal(empty.ok, false);
      assert.equal(empty.error.code, 'empty_response');
    });
  });
});

test('MCP returns structured WAF failures', async () => {
  await withServer({
    '/waf': route('text/html', '', { status: 202, headers: { 'x-amzn-waf-action': 'challenge' } }),
  }, async (base) => {
    const lines = [];
    await handleMcpMessage(JSON.stringify({
      jsonrpc: '2.0', id: 91, method: 'tools/call',
      params: { name: 'discover_assets', arguments: { url: `${base}/waf`, options: { retries: 0, respectRobots: false } } },
    }), (line) => lines.push(JSON.parse(line)));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].result.isError, true);
    assert.equal(lines[0].result.structuredContent.ok, false);
    assert.equal(lines[0].result.structuredContent.error.code, 'waf_challenge');
  });
});

test('include filters discovered assets without making the seed page undiscoverable', async () => {
  await withServer({
    '/': route('text/html', '<model-viewer src="/models/a.glb"></model-viewer>'),
    '/models/a.glb': route('model/gltf-binary', makeGlb({ asset: { version: '2.0' } })),
  }, async (base) => {
    const result = await discover(base, { retries: 0, respectRobots: false, include: ['/models/'] });
    assert.equal(result.ok, true);
    assert.ok(result.data.assets.some((asset) => asset.url.endsWith('/models/a.glb')));
  });
});

test('seed redirects retain include context', async () => {
  await withServer({
    '/start': { redirect: '/final' },
    '/final': route('text/html', '<model-viewer src="/models/a.glb"></model-viewer>'),
    '/models/a.glb': route('model/gltf-binary', makeGlb({ asset: { version: '2.0' } })),
  }, async (base) => {
    const result = await discover(`${base}/start`, { retries: 0, respectRobots: false, include: ['/models/'] });
    assert.equal(result.ok, true);
    assert.ok(result.data.assets.some((asset) => asset.url.endsWith('/models/a.glb')));
  });
});

test('a Grabber instance starts each discovery with fresh coverage state', async () => {
  await withServer({
    '/': route('text/html', '<model-viewer src="/models/a.glb"></model-viewer>'),
    '/models/a.glb': route('model/gltf-binary', makeGlb({ asset: { version: '2.0' } })),
  }, async (base) => {
    const grabber = new Grabber({ retries: 0, respectRobots: false });
    const first = await grabber.discover(base);
    const second = await grabber.discover(base);
    assert.equal(first.pagesFetched, 1);
    assert.equal(second.pagesFetched, 1);
    assert.equal(second.assets.length, 1);
    assert.deepEqual(second.pages, [new URL(base).href]);
  });
});

test('extensionless opaque assets are retained and labeled instead of silently skipped', async () => {
  await withTempDir(async (outDir) => {
    await withServer({
      '/': route('text/html', '<img src="/assets/123">'),
      '/assets/123': route('application/octet-stream', Buffer.from([0, 1, 2, 3])),
    }, async (base) => {
      const result = await grab(base, { outDir, retries: 0, respectRobots: false });
      const asset = result.data.assets.find((item) => item.url.endsWith('/assets/123'));
      assert.ok(asset);
      assert.equal(asset.status, 'downloaded');
      assert.equal(asset.outputFormat, 'bin');
      assert.ok(asset.limitations.some((item) => item.code === 'unknown_format'));
    });
  });
});
