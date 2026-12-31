import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { evidence, evidenceIdFor } from '../src/core/evidence.js';
import { auditGrab } from '../src/analysis/report.js';
import { analyzeJavaScript, analyzeJavaScriptTarget } from '../src/analysis/javascript.js';
import { extractHarEntries } from '../src/discovery/har.js';
import { grab } from '../src/core/crawler.js';
import { TOOL_DEFINITIONS, handleMcpMessage } from '../src/mcp/server.js';
import { route, withServer, withTempDir } from './helpers.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9wAAAAABJRU5ErkJggg==', 'base64');

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

test('evidence envelopes carry a stable content-addressed evidenceId', () => {
  const data = { assets: [{ url: 'https://x.test/a.png', sha256: 'abc', status: 'downloaded' }] };
  const first = evidence('grab_assets', 'https://x.test/', data);
  const second = evidence('grab_assets', 'https://x.test/', data);
  assert.match(first.evidenceId, /^ga-ev-[0-9a-f]{16}$/);
  assert.equal(first.evidenceId, second.evidenceId);
  const changed = evidence('grab_assets', 'https://x.test/', { assets: [{ url: 'https://x.test/b.png', sha256: 'def', status: 'downloaded' }] });
  assert.notEqual(first.evidenceId, changed.evidenceId);
  assert.equal(evidenceIdFor('grab_assets', 'https://x.test/', data), first.evidenceId);
});

test('analyzeJavaScript reports endpoints, methods, imports, routes, and source map without executing', () => {
  const source = [
    "import { helper } from './helper.js';",
    "const req = require('axios');",
    "fetch('/api/inbox');",
    "axios.post('/api/messages', { subject: 'hi' });",
    "fetch(`/api/users/${id}`);",
    "const route = '/dashboard/settings';",
    "import('./lazy.js');",
    '//# sourceMappingURL=app.js.map',
  ].join('\n');
  const result = analyzeJavaScript(source, 'https://app.test/static/app.js');
  assert.equal(result.executed, false);
  assert.ok(result.endpoints.some((e) => e.url === 'https://app.test/api/inbox' && e.method === 'GET'));
  assert.ok(result.endpoints.some((e) => e.url === 'https://app.test/api/messages' && e.method === 'POST'));
  assert.ok(!result.endpoints.some((e) => e.url.includes('${')), 'template-built URL must stay unknown');
  assert.ok(result.routes.some((r) => r.path === '/dashboard/settings'));
  assert.ok(result.imports.some((i) => i.specifier === './helper.js' && i.resolved === 'https://app.test/static/helper.js'));
  assert.ok(result.imports.some((i) => i.specifier === 'axios' && i.external === true && i.resolved === null));
  assert.ok(result.imports.some((i) => i.specifier === './lazy.js' && i.kind === 'dynamic-import'));
  assert.equal(result.sourceMap.url, 'https://app.test/static/app.js.map');
  assert.ok(result.limitations.some((l) => l.code === 'static_only'));
});

test('analyzeJavaScriptTarget reads a local file with a placeholder-base limitation', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'bundle.js');
    await writeFile(file, "fetch('/api/ping');\n");
    const result = await analyzeJavaScriptTarget(file, {});
    assert.ok(result.endpoints.some((e) => e.method === 'GET'));
    assert.ok(result.limitations.some((l) => l.code === 'local_placeholder_base'));
  });
});

test('extractHarEntries parses HAR 1.2 requests and rejects invalid input', () => {
  const har = JSON.stringify({
    log: {
      entries: [
        { request: { method: 'get', url: 'https://cdn.test/hero.png' }, response: { status: 200, content: { mimeType: 'image/png' } } },
        { request: { method: 'POST', url: 'https://api.test/api/inbox' }, response: { status: 200, content: { mimeType: 'application/json' } } },
        { request: { method: 'GET', url: 'data:text/plain;base64,SGVsbG8=' }, response: { status: 200 } },
      ],
    },
  });
  const { entries, truncated } = extractHarEntries(har);
  assert.equal(truncated, false);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].method, 'GET');
  assert.equal(entries[1].mimeType, 'application/json');
  assert.throws(() => extractHarEntries('not json'), (err) => err.code === 'har_invalid_json');
  assert.throws(() => extractHarEntries('{}'), (err) => err.code === 'har_invalid_format');
});

test('grab ingests assets recorded in a HAR capture', async () => {
  await withTempDir(async (outDir) => {
    await withServer({
      '/': route('text/html', '<html><body>landing</body></html>'),
      '/hero.png': route('image/png', PNG),
    }, async (base) => {
      const harPath = path.join(outDir, 'capture.har');
      await writeFile(harPath, JSON.stringify({
        log: { entries: [{ request: { method: 'GET', url: `${base}/hero.png` }, response: { status: 200, content: { mimeType: 'image/png' } } }] },
      }));
      const result = await grab(`${base}/`, { outDir: path.join(outDir, 'grabbed'), harPath, retries: 0, respectRobots: false });
      assert.equal(result.ok, true);
      const asset = result.data.assets.find((item) => item.url.endsWith('/hero.png'));
      assert.ok(asset, 'HAR-recorded asset should be downloaded');
      assert.equal(asset.source, 'har');
      const manifest = JSON.parse(await readFile(result.data.manifestPath, 'utf8'));
      assert.match(manifest.evidenceId, /^ga-ev-/);
      assert.equal(manifest.provenance.tool, 'grabberanything');
      assert.equal(manifest.provenance.version, '0.5.3');
    });
  });
});

test('auditGrab verifies hashes and reports tampering, missing files, and unselected assets', async () => {
  await withTempDir(async (dir) => {
    const assetBytes = Buffer.from('fake-png-bytes');
    await writeFile(path.join(dir, 'pixel.png'), assetBytes);
    const manifest = {
      schema: 'grabberanything/manifest/v1',
      ok: true,
      targetUrl: 'https://example.test/',
      assets: [
        { url: 'https://example.test/pixel.png', path: 'pixel.png', status: 'downloaded', category: 'image', sha256: sha256(assetBytes) },
        { url: 'https://example.test/gone.png', path: 'gone.png', status: 'downloaded', category: 'image', sha256: sha256(Buffer.from('gone')) },
      ],
      discovered: [
        { url: 'https://example.test/pixel.png' },
        { url: 'https://example.test/skipped.png' },
      ],
      limitations: [{ code: 'slow', message: 'one slow asset' }],
    };
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest));

    const clean = await auditGrab(dir);
    assert.equal(clean.integrity.verified, 1);
    assert.equal(clean.integrity.missingCount, 1);
    assert.equal(clean.ok, false, 'a missing file must fail the audit');
    assert.equal(clean.notSelected.count, 1);
    assert.equal(clean.notSelected.urls[0], 'https://example.test/skipped.png');
    assert.ok(clean.limitationsGrouped.some((g) => g.code === 'slow' && g.count === 1));

    await writeFile(path.join(dir, 'pixel.png'), Buffer.from('tampered-bytes'));
    const tampered = await auditGrab(dir);
    assert.equal(tampered.integrity.mismatchedCount, 1);
    assert.equal(tampered.integrity.mismatched[0].expected, sha256(assetBytes));
    assert.ok(tampered.limitations.some((l) => l.code === 'hash_mismatch'));
  });
});

test('auditGrab rejects a directory without a manifest', async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(() => auditGrab(dir), (err) => err.code === 'manifest_not_found');
  });
});

test('MCP exposes audit_grab and analyze_javascript tools', async () => {
  const names = TOOL_DEFINITIONS.map((t) => t.name);
  assert.ok(names.includes('audit_grab'));
  assert.ok(names.includes('analyze_javascript'));
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'bundle.js');
    await writeFile(file, "fetch('/api/ping');\n");
    const lines = [];
    await handleMcpMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'analyze_javascript', arguments: { target: file } } },
      (line) => lines.push(line),
    );
    const message = JSON.parse(lines[0]);
    const payload = JSON.parse(message.result.content[0].text);
    assert.equal(payload.operation, 'analyze_javascript');
    assert.ok(payload.data.endpoints.length >= 1);
  });
});
