import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { appendTempCredentials, grabTempInbox } from '../src/email/temp-mail.js';
import { analyzeJavaScript } from '../src/analysis/javascript.js';
import { grab } from '../src/core/crawler.js';
import { handleMcpMessage } from '../src/mcp/server.js';
import { parseArgs } from '../src/cli.js';
import { route, withServer, withTempDir } from './helpers.js';

const EML = 'From: a@example.test\r\nTo: b@mail.test\r\nSubject: hi\r\n\r\nbody\r\n';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9wAAAAABJRU5ErkJggg==', 'base64');

/** mail.tm-style mock with configurable message list / reported total / empty polls. */
async function withMockProvider({ messages = [], totalItems = null, emptyPolls = 0 } = {}, run) {
  let polls = 0;
  const accounts = new Map();
  const server = http.createServer(async (req, res) => {
    const send = (status, obj, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type });
      res.end(typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj));
    };
    const readBody = () => new Promise((resolve) => {
      let data = '';
      req.on('data', (c) => { data += c; });
      req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
    });
    if (req.method === 'POST' && req.url === '/accounts') {
      const body = await readBody();
      accounts.set(body.address, body.password);
      return send(201, { id: 'acc-1', address: body.address });
    }
    if (req.method === 'POST' && req.url === '/token') {
      const body = await readBody();
      if (accounts.get(body.address) !== body.password) return send(401, { message: 'Invalid credentials' });
      return send(200, { token: 'secret-token' });
    }
    if (req.headers.authorization !== 'Bearer secret-token') return send(401, { message: 'unauthorized' });
    if (req.method === 'GET' && req.url === '/messages') {
      polls++;
      if (polls <= emptyPolls) return send(200, { 'hydra:member': [], 'hydra:totalItems': totalItems ?? messages.length });
      return send(200, {
        'hydra:member': messages.map((m) => ({ id: m.id, subject: m.subject || 'hi', from: { address: 'a@example.test' } })),
        'hydra:totalItems': totalItems ?? messages.length,
      });
    }
    const detail = req.url.match(/^\/messages\/(.+)$/);
    if (req.method === 'GET' && detail) return send(200, { id: detail[1], subject: 'hi', from: { address: 'a@example.test' }, attachments: [] });
    const source = req.url.match(/^\/sources\/(.+)$/);
    if (req.method === 'GET' && source) return send(200, EML, 'text/plain');
    return send(404, { message: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run(base);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('E23: watch window expiring empty is an explicit limitation, not silent ok:true', async () => {
  await withMockProvider({ messages: [] }, async (base) => {
    await withTempDir(async (dir) => {
      const result = await grabTempInbox({
        baseUrl: base, address: 'watch@mail.test', password: 'pw-secret',
        createIfMissing: true, outDir: dir, watchSeconds: 0.2, watchIntervalMs: 25,
      });
      assert.equal(result.stats.messages, 0);
      assert.equal(result.ok, false);
      assert.ok(result.limitations.some((l) => l.code === 'watch_window_empty'));
      const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8'));
      assert.ok(manifest.limitations.some((l) => l.code === 'watch_window_empty'));
      assert.ok(!JSON.stringify(manifest).includes('pw-secret'), 'manifest must never contain the password');
    });
  });
});

test('E23: mail arriving inside the watch window is grabbed without the empty limitation', async () => {
  await withMockProvider({ messages: [{ id: 'm1' }], emptyPolls: 2 }, async (base) => {
    await withTempDir(async (dir) => {
      const result = await grabTempInbox({
        baseUrl: base, address: 'watch@mail.test', password: 'pw-secret',
        createIfMissing: true, outDir: dir, watchSeconds: 5, watchIntervalMs: 20,
      });
      assert.equal(result.ok, true);
      assert.equal(result.stats.messages, 1);
      assert.ok(!result.limitations.some((l) => l.code === 'watch_window_empty'));
    });
  });
});

test('E24: provider-reported total beyond fetched count is a messages_truncated limitation', async () => {
  await withMockProvider({ messages: [{ id: 'm1' }, { id: 'm2' }], totalItems: 3 }, async (base) => {
    await withTempDir(async (dir) => {
      const result = await grabTempInbox({
        baseUrl: base, address: 'page@mail.test', password: 'pw-secret',
        createIfMissing: true, outDir: dir, maxMessages: 2,
      });
      assert.equal(result.stats.messages, 2);
      assert.equal(result.stats.providerTotalItems, 3);
      assert.equal(result.stats.truncated, true);
      const lim = result.limitations.find((l) => l.code === 'messages_truncated');
      assert.ok(lim);
      assert.equal(lim.totalItems, 3);
      assert.equal(lim.fetched, 2);
    });
  });
});

test('E24: no truncation limitation when the fetched count matches the provider total', async () => {
  await withMockProvider({ messages: [{ id: 'm1' }] }, async (base) => {
    await withTempDir(async (dir) => {
      const result = await grabTempInbox({
        baseUrl: base, address: 'page@mail.test', password: 'pw-secret',
        createIfMissing: true, outDir: dir,
      });
      assert.equal(result.stats.providerTotalItems, 1);
      assert.equal(result.stats.truncated, false);
      assert.ok(!result.limitations.some((l) => l.code === 'messages_truncated'));
    });
  });
});

test('E06: MCP generate_temp_address can omit the password from its reply', async () => {
  const lines = [];
  await handleMcpMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'generate_temp_address', arguments: { domains: ['mail.tm'], includePassword: false } } },
    (line) => lines.push(line),
  );
  const payload = JSON.parse(JSON.parse(lines[0]).result.content[0].text);
  assert.match(payload.data.address, /@mail\.tm$/);
  assert.equal(payload.data.password, undefined);

  const shown = [];
  await handleMcpMessage(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'generate_temp_address', arguments: { domains: ['mail.tm'] } } },
    (line) => shown.push(line),
  );
  const shownPayload = JSON.parse(JSON.parse(shown[0]).result.content[0].text);
  assert.equal(typeof shownPayload.data.password, 'string');
});

test('E06: CLI parses --hide-password for temp-mail generate', () => {
  const parsed = parseArgs(['temp-mail', 'generate', '--hide-password']);
  assert.equal(parsed.command, 'temp-mail');
  assert.equal(parsed.options.hidePassword, true);
});

test('E13: template-literal endpoints are reported by static prefix at template-prefix confidence', () => {
  const result = analyzeJavaScript(
    'fetch(`/api/users/${id}`);\nfetch(\'/api/inbox\');\nconst suffix = `/mail/${id}`;\n',
    'https://app.test/static/app.js',
  );
  const templated = result.endpoints.find((e) => e.confidence === 'template-prefix');
  assert.ok(templated, 'expected a template-prefix endpoint');
  assert.equal(new URL(templated.url).pathname, '/api/users/');
  assert.ok(result.endpoints.some((e) => new URL(e.url).pathname === '/api/inbox' && e.confidence === 'api'));
  assert.ok(result.routes.some((r) => r.path === '/mail/' && r.confidence === 'template-prefix'));
  assert.ok(!result.endpoints.some((e) => e.url.includes('${')));
});

test('E16: HAR ingest counts are recorded in grab stats and the manifest', async () => {
  await withTempDir(async (dir) => {
    await withServer({
      '/': route('text/html', '<html><body>landing</body></html>'),
      '/hero.png': route('image/png', PNG),
    }, async (base) => {
      const { writeFile } = await import('node:fs/promises');
      const harPath = path.join(dir, 'capture.har');
      await writeFile(harPath, JSON.stringify({
        log: { entries: [{ request: { method: 'GET', url: `${base}/hero.png` }, response: { status: 200, content: { mimeType: 'image/png' } } }] },
      }));
      const result = await grab(`${base}/`, { outDir: path.join(dir, 'grabbed'), harPath, retries: 0, respectRobots: false });
      assert.equal(result.ok, true);
      assert.deepEqual(result.stats.har, { entriesIngested: 1, totalEntries: 1, truncated: false, connectEntries: 0 });
      const manifest = JSON.parse(await readFile(result.data.manifestPath, 'utf8'));
      assert.equal(manifest.stats.har.entriesIngested, 1);
    });
  });
});

test('E06: newly created credentials files are owner-only (0600) on POSIX', async (t) => {
  if (process.platform === 'win32') { t.skip('POSIX only'); return; }
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'saved_emails.txt');
    await appendTempCredentials(file, { address: 'a@mail.test', password: 'pw' });
    const info = await stat(file);
    assert.equal(info.mode & 0o777, 0o600);
  });
});

test('E32: zero messages without a watch window carries an empty_result_ambiguous unknown (ok stays true)', async () => {
  await withMockProvider({ messages: [] }, async (base) => {
    await withTempDir(async (dir) => {
      const result = await grabTempInbox({
        baseUrl: base, address: 'empty@mail.test', password: 'pw',
        createIfMissing: true, outDir: dir,
      });
      assert.equal(result.ok, true);
      assert.equal(result.stats.messages, 0);
      assert.ok(result.unknowns.some((u) => u.code === 'empty_result_ambiguous'));
      const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8'));
      assert.ok(manifest.unknowns.some((u) => u.code === 'empty_result_ambiguous'));
      assert.ok(!JSON.stringify(manifest).includes('pw-secret'));
    });
  });
});

test('E21: snake_case download_url attachment references are honored', async () => {
  const PDF = Buffer.from('%PDF-1.4 snake-case attachment');
  const accounts = new Map();
  const server = http.createServer(async (req, res) => {
    const send = (status, obj, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type });
      res.end(typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj));
    };
    const readBody = () => new Promise((resolve) => {
      let data = '';
      req.on('data', (c) => { data += c; });
      req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
    });
    if (req.method === 'POST' && req.url === '/accounts') {
      const body = await readBody();
      accounts.set(body.address, body.password);
      return send(201, { id: 'acc-1', address: body.address });
    }
    if (req.method === 'POST' && req.url === '/token') {
      const body = await readBody();
      if (accounts.get(body.address) !== body.password) return send(401, { message: 'bad credentials' });
      return send(200, { token: 'secret-token' });
    }
    if (req.headers.authorization !== 'Bearer secret-token') return send(401, { message: 'unauthorized' });
    if (req.method === 'GET' && req.url === '/messages') {
      return send(200, { 'hydra:member': [{ id: 'm1', subject: 'hi', from: { address: 'a@example.test' } }], 'hydra:totalItems': 1 });
    }
    if (req.method === 'GET' && req.url === '/messages/m1') {
      return send(200, { id: 'm1', subject: 'hi', from: { address: 'a@example.test' }, attachments: [{ id: 'a1', filename: 'report.pdf', download_url: '/dl/report.pdf' }] });
    }
    if (req.method === 'GET' && req.url === '/sources/m1') return send(200, EML, 'text/plain');
    if (req.method === 'GET' && req.url === '/dl/report.pdf') return send(200, PDF, 'application/pdf');
    return send(404, { message: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await withTempDir(async (dir) => {
      const result = await grabTempInbox({
        baseUrl: base, address: 'att@mail.test', password: 'pw-secret',
        createIfMissing: true, outDir: dir,
      });
      assert.equal(result.ok, true);
      assert.equal(result.messages.length, 1);
      assert.equal(result.messages[0].attachments.length, 1);
      assert.equal(result.messages[0].attachments[0].filename, 'report.pdf');
      assert.equal(result.messages[0].attachments[0].status, 'downloaded');
      assert.ok(!result.limitations.some((l) => l.code === 'attachment_fetch_failed'));
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('E13: concatenated endpoints are reported at concat-prefix confidence', () => {
  const result = analyzeJavaScript(
    "fetch('/api/items/' + id);\nconst p = '/mail/' + id;\n",
    'https://app.test/static/app.js',
  );
  const ep = result.endpoints.find((e) => e.confidence === 'concat-prefix');
  assert.ok(ep, 'expected a concat-prefix endpoint');
  assert.equal(new URL(ep.url).pathname, '/api/items/');
  assert.ok(result.routes.some((r) => r.path === '/mail/' && r.confidence === 'concat-prefix'));
});

test('E06: appending tightens a pre-existing world-readable credentials file to 0600 (POSIX)', async (t) => {
  if (process.platform === 'win32') { t.skip('POSIX only'); return; }
  const { writeFile, chmod } = await import('node:fs/promises');
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'saved_emails.txt');
    await writeFile(file, 'old@mail.test,oldpw\n', 'utf8');
    await chmod(file, 0o644);
    assert.equal((await stat(file)).mode & 0o777, 0o644);
    await appendTempCredentials(file, { address: 'new@mail.test', password: 'newpw' });
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const text = await readFile(file, 'utf8');
    assert.ok(text.includes('old@mail.test,oldpw'));
    assert.ok(text.includes('new@mail.test,newpw'));
  });
});

function harFile(entries) {
  return JSON.stringify({ log: { entries } });
}

test('bot_challenge: /cdn-cgi/ capture noise is skipped while real assets still land', async () => {
  await withTempDir(async (dir) => {
    await withServer({
      '/': route('text/html', '<html><body>landing</body></html>'),
      '/hero.png': route('image/png', PNG),
    }, async (base) => {
      const harPath = path.join(dir, 'capture.har');
      await writeFile(harPath, harFile([
        { request: { method: 'GET', url: `${base}/cdn-cgi/challenge-platform/scripts/jsd/main.js` }, response: { status: 403, content: { mimeType: 'text/javascript' } } },
        { request: { method: 'GET', url: `${base}/cdn-cgi/styles/cf.errors.css` }, response: { status: 403, content: { mimeType: 'text/css' } } },
        { request: { method: 'GET', url: `${base}/hero.png` }, response: { status: 200, content: { mimeType: 'image/png' } } },
      ]));
      const result = await grab(`${base}/`, { outDir: path.join(dir, 'grabbed'), harPath, retries: 0, respectRobots: false });
      assert.equal(result.ok, true);
      assert.ok(!result.data.discovered.some((a) => a.url.includes('/cdn-cgi/')), 'challenge infrastructure must not be reported as site assets');
      assert.ok(result.data.assets.some((a) => a.url.endsWith('/hero.png') && a.status === 'downloaded'));
      assert.ok(result.data.limitations.some((l) => l.code === 'bot_challenge_assets_skipped'));
      assert.ok(!result.data.limitations.some((l) => l.code === 'bot_challenge'), 'app was reached, so no strong bot_challenge limitation');
    });
  });
});

test('bot_challenge: challenge-only capture reports that the app was never reached', async () => {
  await withTempDir(async (dir) => {
    await withServer({
      '/': route('text/html', '<html><body>landing</body></html>'),
    }, async (base) => {
      const harPath = path.join(dir, 'capture.har');
      await writeFile(harPath, harFile([
        { request: { method: 'GET', url: `${base}/cdn-cgi/challenge-platform/scripts/jsd/main.js` }, response: { status: 403, content: { mimeType: 'text/javascript' } } },
        { request: { method: 'GET', url: `${base}/cdn-cgi/images/cf-icon.png` }, response: { status: 403, content: { mimeType: 'image/png' } } },
      ]));
      const result = await grab(`${base}/`, { outDir: path.join(dir, 'grabbed'), harPath, retries: 0, respectRobots: false });
      assert.equal(result.data.discovered.length, 0);
      assert.ok(result.data.limitations.some((l) => l.code === 'bot_challenge'));
      assert.ok(result.data.limitations.some((l) => l.code === 'bot_challenge_assets_skipped'));
    });
  });
});

test('har_connect_only: a HAR with only CONNECT tunnels is reported explicitly, not silently empty', async () => {
  await withTempDir(async (dir) => {
    await withServer({
      '/': route('text/html', '<html><body>landing</body></html>'),
    }, async (base) => {
      const harPath = path.join(dir, 'capture.har');
      await writeFile(harPath, harFile([
        { request: { method: 'CONNECT', url: 'https://temp-mail.org' }, response: { status: 200, content: { mimeType: '' } } },
        { request: { method: 'CONNECT', url: 'https://cdn.jsdelivr.net' }, response: { status: 200, content: { mimeType: '' } } },
      ]));
      const result = await grab(`${base}/`, { outDir: path.join(dir, 'grabbed'), harPath, retries: 0, respectRobots: false });
      assert.equal(result.data.discovered.length, 0);
      assert.deepEqual(result.stats.har, { entriesIngested: 0, totalEntries: 2, truncated: false, connectEntries: 2 });
      const lim = result.data.limitations.find((l) => l.code === 'har_connect_only');
      assert.ok(lim, 'expected har_connect_only limitation');
      assert.match(lim.message, /HTTPS decryption was not active/);
    });
  });
});

test('har_connect_only: CONNECT tunnels beside real requests do not trigger it', async () => {
  await withTempDir(async (dir) => {
    await withServer({
      '/': route('text/html', '<html><body>landing</body></html>'),
      '/hero.png': route('image/png', PNG),
    }, async (base) => {
      const harPath = path.join(dir, 'capture.har');
      await writeFile(harPath, harFile([
        { request: { method: 'CONNECT', url: 'https://cdn.jsdelivr.net' }, response: { status: 200, content: { mimeType: '' } } },
        { request: { method: 'GET', url: `${base}/hero.png` }, response: { status: 200, content: { mimeType: 'image/png' } } },
      ]));
      const result = await grab(`${base}/`, { outDir: path.join(dir, 'grabbed'), harPath, retries: 0, respectRobots: false });
      assert.ok(!result.data.limitations.some((l) => l.code === 'har_connect_only'));
      assert.equal(result.stats.har.entriesIngested, 1);
      assert.equal(result.stats.har.connectEntries, 1);
      assert.ok(result.data.assets.some((a) => a.url.endsWith('/hero.png') && a.status === 'downloaded'));
    });
  });
});
