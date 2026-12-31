import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { captureWithCdp, cdpAssetFromRequest } from '../src/discovery/cdp.js';
import { extractManifestAssets } from '../src/discovery/extract.js';
import { grab } from '../src/core/crawler.js';
import { convertTarget, formatCatalog } from '../src/core/target.js';
import { makeGlb, parseGlb } from '../src/formats/glb.js';
import { sniff } from '../src/formats/detect.js';
import { route, withServer, withTempDir } from './helpers.js';

class FakeCdpWebSocket {
  static targetUrl = '';
  static events = [];
  static resources = [];
  static dom = [];

  constructor(url) {
    this.url = url;
    this.listeners = new Map();
    this.readyState = 0;
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit('open', {});
    });
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }

  emit(type, event = {}) {
    for (const listener of this.listeners.get(type) || []) listener(event);
  }

  send(raw) {
    const message = JSON.parse(raw);
    queueMicrotask(() => this.handle(message));
  }

  handle(message) {
    const reply = (result = {}) => this.emit('message', { data: JSON.stringify({ id: message.id, result }) });
    if (message.method === 'Target.getTargets') {
      reply({ targetInfos: [{ type: 'page', targetId: 'page-1', url: FakeCdpWebSocket.targetUrl }] });
    } else if (message.method === 'Target.attachToTarget') {
      reply({ sessionId: 'session-1' });
    } else if (message.method === 'Network.enable') {
      reply();
      for (const event of FakeCdpWebSocket.events) this.emit('message', { data: JSON.stringify(event) });
    } else if (message.method === 'Runtime.evaluate') {
      reply({ result: { value: JSON.stringify({ resources: FakeCdpWebSocket.resources, dom: FakeCdpWebSocket.dom }) } });
    } else {
      reply();
    }
  }

  close() { this.readyState = 3; }
}

function request(requestId, url, headers = {}) {
  return { method: 'Network.requestWillBeSent', params: { requestId, request: { url, headers } } };
}

function response(requestId, url, status, mimeType) {
  return { method: 'Network.responseReceived', params: { requestId, response: { url, status, mimeType, headers: {} } } };
}

async function withFakeCdp({ targetUrl, events = [], resources = [], dom = [] }, run) {
  const original = globalThis.WebSocket;
  FakeCdpWebSocket.targetUrl = targetUrl;
  FakeCdpWebSocket.events = events;
  FakeCdpWebSocket.resources = resources;
  FakeCdpWebSocket.dom = dom;
  globalThis.WebSocket = FakeCdpWebSocket;
  try { return await run(); }
  finally { globalThis.WebSocket = original; }
}

test('CDP request filtering keeps public assets and rejects unsafe or browser-only URLs', () => {
  const base = 'https://site.test/preview';
  const publicAsset = cdpAssetFromRequest('https://site.test/models/a.glb', base, { status: 200, contentType: 'model/gltf-binary' });
  assert.equal(publicAsset.record.category, 'model');
  assert.equal(publicAsset.record.format, 'glb');
  assert.equal(cdpAssetFromRequest('blob:https://site.test/model', base).code, 'cdp_browser_only_asset');
  assert.equal(cdpAssetFromRequest('https://site.test/models/a.glb', base, { status: 200, headers: { authorization: 'Bearer secret' } }).code, 'cdp_credentials_skipped');
  assert.equal(cdpAssetFromRequest('https://site.test/models/a.glb?access_token=secret', base, { status: 200 }).code, 'cdp_credentials_skipped');
  assert.equal(cdpAssetFromRequest('https://site.test/models/a.glb', base, { status: 404 }).code, 'cdp_response_not_public');
  assert.equal(cdpAssetFromRequest('https://site.test/about', base, { status: 200, contentType: 'text/html' }).code, 'cdp_not_asset');
});

test('CDP capture returns public URLs and explicit limitations', async () => {
  const target = 'https://site.test/preview';
  const events = [
    request('public', 'https://site.test/models/public.glb'),
    response('public', 'https://site.test/models/public.glb', 200, 'model/gltf-binary'),
    request('api', 'https://site.test/api/model'),
    response('api', 'https://site.test/api/model', 200, 'model/gltf+json'),
    request('blob', 'blob:https://site.test/model'),
    response('blob', 'blob:https://site.test/model', 200, 'application/octet-stream'),
    request('auth', 'https://site.test/models/private.glb', { authorization: 'Bearer secret' }),
    response('auth', 'https://site.test/models/private.glb', 200, 'model/gltf-binary'),
    request('missing', 'https://site.test/models/missing.glb'),
    response('missing', 'https://site.test/models/missing.glb', 404, 'text/plain'),
    request('page', 'https://site.test/about'),
    response('page', 'https://site.test/about', 200, 'text/html'),
    request('redirect', 'https://site.test/models/old.glb'),
    request('redirect', 'https://site.test/models/final.glb'),
    response('redirect', 'https://site.test/models/old.glb', 302, 'text/plain'),
    response('redirect', 'https://site.test/models/final.glb', 200, 'model/gltf-binary'),
  ];
  await withFakeCdp({ targetUrl: target, events, resources: ['https://site.test/performance.glb'], dom: ['blob:https://site.test/dom'] }, async () => {
    const result = await captureWithCdp(target, 'ws://fake', 0);
    const urls = result.assets.map((asset) => asset.url);
    assert.ok(urls.includes('https://site.test/models/public.glb'));
    assert.ok(urls.includes('https://site.test/api/model'));
    assert.ok(urls.includes('https://site.test/performance.glb'));
    assert.ok(urls.includes('https://site.test/models/final.glb'));
    assert.ok(!urls.includes('https://site.test/models/old.glb'));
    assert.ok(!urls.some((url) => url.includes('private') || url.includes('missing') || url.startsWith('blob:')));
    assert.equal(result.assets.find((asset) => asset.url.endsWith('/api/model')).format, 'gltf');
    const codes = new Set(result.limitations.map((item) => item.code));
    assert.ok(codes.has('cdp_browser_only_asset'));
    assert.ok(codes.has('cdp_credentials_skipped'));
    assert.ok(codes.has('cdp_response_not_public'));
  });
});

test('CDP discovery downloads public assets after an ordinary target fetch failure', async () => {
  const glb = makeGlb({ asset: { version: '2.0' }, meshes: [] });
  await withTempDir(async (outDir) => {
    await withServer({
      '/preview': route('text/html', 'not found', { status: 404 }),
      '/models/public.glb': route('model/gltf-binary', glb),
    }, async (base) => {
      const target = `${base}/preview`;
      const model = `${base}/models/public.glb`;
      await withFakeCdp({ targetUrl: target, events: [request('model', model), response('model', model, 200, 'model/gltf-binary')] }, async () => {
        const result = await grab(target, { outDir, cdpUrl: 'ws://fake', waitMs: 0, retries: 0, respectRobots: false });
        assert.equal(result.ok, true, JSON.stringify(result.error));
        assert.ok(result.data.assets.some((asset) => asset.url === model && asset.status === 'downloaded'));
        assert.ok(result.data.limitations.some((item) => item.code === 'http_404'));
      });
    });
  });
});

test('CDP capture does not hide a WAF target failure', async () => {
  const glb = makeGlb({ asset: { version: '2.0' }, meshes: [] });
  await withTempDir(async (outDir) => {
    await withServer({
      '/waf': route('text/html', '', { status: 202, headers: { 'x-amzn-waf-action': 'challenge' } }),
      '/models/public.glb': route('model/gltf-binary', glb),
    }, async (base) => {
      const target = `${base}/waf`;
      const model = `${base}/models/public.glb`;
      await withFakeCdp({ targetUrl: target, events: [request('model', model), response('model', model, 200, 'model/gltf-binary')] }, async () => {
        const result = await grab(target, { outDir, cdpUrl: 'ws://fake', waitMs: 0, retries: 0, respectRobots: false });
        assert.equal(result.ok, false);
        assert.equal(result.error.code, 'waf_challenge');
      });
    });
  });
});

test('an officially downloaded VRM can be converted locally', async () => {
  await withTempDir(async (dir) => {
    const source = path.join(dir, 'avatar.vrm');
    const output = path.join(dir, 'avatar.glb');
    const bytes = makeGlb({ asset: { version: '2.0' }, extensionsUsed: ['VRM'] }, Buffer.from([1, 2, 3, 4]));
    await writeFile(source, bytes);
    const result = await convertTarget(source, output, {});
    assert.equal(result.ok, true);
    assert.deepEqual(await readFile(output), bytes);
    assert.ok(formatCatalog().nativeConversion.includes('vrm'));
  });
});

test('JSON VRM files convert locally and MIME detection recognizes VRM', async () => {
  assert.equal(sniff(Buffer.alloc(0), 'https://site.test/avatar', 'model/vrm').format, 'vrm');
  await withTempDir(async (dir) => {
    const source = path.join(dir, 'avatar.vrm');
    const output = path.join(dir, 'avatar.glb');
    await writeFile(source, JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ uri: 'data:application/octet-stream;base64,AAAAAA==', byteLength: 4 }],
    }));
    const result = await convertTarget(source, output, {});
    assert.equal(result.ok, true);
    assert.equal(result.data.outputFormat, 'glb');
    assert.equal(parseGlb(await readFile(output)).json.buffers[0].uri, undefined);
  });
});

test('JSON VRM manifests expose buffer and image dependencies', () => {
  const result = extractManifestAssets(JSON.stringify({
    asset: { version: '2.0' }, buffers: [{ uri: 'mesh.bin', byteLength: 4 }], images: [{ uri: 'texture.png' }],
  }), 'https://site.test/avatar.vrm', 'vrm');
  assert.ok(result.some((asset) => asset.url.endsWith('/mesh.bin')));
  assert.ok(result.some((asset) => asset.url.endsWith('/texture.png')));
});
