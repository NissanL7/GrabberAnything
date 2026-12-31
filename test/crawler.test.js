import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeGlb } from '../src/formats/glb.js';
import { grab, discover } from '../src/core/crawler.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9wAAAAABJRU5ErkJggg==', 'base64');

async function withServer(routes, run) {
  const server = http.createServer((req, res) => {
    const route = routes[req.url];
    if (!route) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(route.status || 200, { 'content-type': route.type || 'text/plain' });
    res.end(typeof route.body === 'function' ? route.body(base) : route.body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { return await run(base); }
  finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
}

function route(type, body) { return { type, body }; }

test('local website grab discovers nested assets and converts models', async () => {
  const glb = makeGlb({ asset: { version: '2.0' }, meshes: [] });
  const obj = Buffer.from('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
  const gltf = Buffer.from(JSON.stringify({
    asset: { version: '2.0' }, buffers: [{ uri: 'c.bin', byteLength: 4 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 4 }], images: [{ uri: 'c.png' }],
  }));
  const routes = {
    '/': route('text/html', '<link rel="stylesheet" href="/style.css"><model-viewer src="/models/a.glb"></model-viewer><a href="/models/b.obj">OBJ</a><a href="/models/c.gltf">glTF</a><script src="/app.js"></script><img src="/textures/direct.png"><a href="/about">About</a>'),
    '/about': route('text/html', '<model-viewer src="/models/about.stl"></model-viewer>'),
    '/app.js': route('text/javascript', 'const m = "/models/from-js.glb";'),
    '/style.css': route('text/css', 'body { background: url("/textures/css.png"); }'),
    '/models/a.glb': route('model/gltf-binary', glb),
    '/models/from-js.glb': route('model/gltf-binary', glb),
    '/models/b.obj': route('text/plain', obj),
    '/models/c.gltf': route('model/gltf+json', gltf),
    '/models/c.bin': route('application/octet-stream', Buffer.from([0, 0, 0, 0])),
    '/models/c.png': route('image/png', PNG),
    '/models/about.stl': route('model/stl', 'solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid x\n'),
    '/textures/direct.png': route('image/png', PNG),
    '/textures/css.png': route('image/png', PNG),
  };
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'grabberanything-test-'));
  try {
    await withServer(routes, async (base) => {
      const result = await grab(`${base}/`, { outDir, crawlPages: true, maxPages: 4, retries: 0, respectRobots: false, types: ['model', 'texture', 'data'] });
      assert.equal(result.ok, true);
      assert.ok(result.data.discovered.some((asset) => asset.url.endsWith('/models/from-js.glb')));
      assert.ok(result.data.discovered.some((asset) => asset.url.endsWith('/textures/css.png')));
      assert.ok(result.data.discovered.some((asset) => asset.url.endsWith('/models/c.bin')));
      assert.ok(result.data.assets.some((asset) => asset.url.endsWith('/models/b.obj') && asset.status === 'converted' && asset.path.endsWith('.glb')));
      assert.ok(result.data.assets.some((asset) => asset.url.endsWith('/models/c.gltf') && asset.status === 'converted'));
      assert.ok(result.data.assets.some((asset) => asset.url.endsWith('/models/about.stl') && asset.status === 'converted'));
      const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8'));
      assert.equal(manifest.schema, 'grabberanything/manifest/v1');
      const second = await grab(`${base}/`, { outDir, crawlPages: true, maxPages: 4, retries: 0, respectRobots: false, types: ['model'] });
      assert.ok(second.data.assets.some((asset) => asset.status === 'skipped'));
    });
  } finally { await rm(outDir, { recursive: true, force: true }); }
});

test('dry-run plans without downloading asset bytes', async () => {
  const routes = { '/': route('text/html', '<model-viewer src="/a.glb"></model-viewer>'), '/a.glb': route('model/gltf-binary', makeGlb({ asset: { version: '2.0' } })) };
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'grabberanything-dry-'));
  try {
    await withServer(routes, async (base) => {
      const result = await grab(`${base}/`, { outDir, dryRun: true, retries: 0, respectRobots: false });
      assert.equal(result.data.assets[0].status, 'planned');
      await assert.rejects(readFile(path.join(outDir, 'a.glb')));
    });
  } finally { await rm(outDir, { recursive: true, force: true }); }
});

test('robots.txt can block a discovered model', async () => {
  const routes = {
    '/': route('text/html', '<model-viewer src="/private/secret.glb"></model-viewer><model-viewer src="/public.glb"></model-viewer>'),
    '/robots.txt': route('text/plain', 'User-agent: *\nDisallow: /private/\n'),
    '/private/secret.glb': route('model/gltf-binary', makeGlb({ asset: { version: '2.0' } })),
    '/public.glb': route('model/gltf-binary', makeGlb({ asset: { version: '2.0' } })),
  };
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'grabberanything-robots-'));
  try {
    await withServer(routes, async (base) => {
      const result = await grab(`${base}/`, { outDir, retries: 0, respectRobots: true });
      assert.ok(!result.data.discovered.some((asset) => asset.url.includes('/private/')));
      assert.ok(result.data.assets.some((asset) => asset.url.endsWith('/public.glb')));
      assert.ok(result.data.limitations.some((item) => item.code === 'blocked_by_policy'));
    });
  } finally { await rm(outDir, { recursive: true, force: true }); }
});

test('sitemap indexes are expanded within the page budget', async () => {
  const routes = {
    '/': route('text/html', '<p>home</p>'),
    '/sitemap.xml': route('text/xml', (base) => `<sitemapindex><sitemap><loc>${base}/sitemap-2.xml</loc></sitemap></sitemapindex>`),
    '/sitemap-2.xml': route('text/xml', (base) => `<urlset><url><loc>${base}/about</loc></url></urlset>`),
    '/about': route('text/html', '<model-viewer src="/about.glb"></model-viewer>'),
    '/about.glb': route('model/gltf-binary', makeGlb({ asset: { version: '2.0' } })),
  };
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'grabberanything-sitemap-'));
  try {
    await withServer(routes, async (base) => {
      const result = await grab(`${base}/`, { outDir, sitemap: true, retries: 0, respectRobots: false });
      assert.ok(result.data.assets.some((asset) => asset.url.endsWith('/about.glb')));
    });
  } finally { await rm(outDir, { recursive: true, force: true }); }
});

test('discover returns coverage without writing an asset manifest', async () => {
  const routes = { '/': route('text/html', '<model-viewer src="/a.glb"></model-viewer>'), '/a.glb': route('model/gltf-binary', makeGlb({ asset: { version: '2.0' } })) };
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'grabberanything-discover-'));
  try {
    await withServer(routes, async (base) => {
      const result = await discover(`${base}/`, { outDir, retries: 0, respectRobots: false });
      assert.equal(result.data.assets.length, 1);
      assert.equal(result.data.manifestPath, undefined);
    });
  } finally { await rm(outDir, { recursive: true, force: true }); }
});
