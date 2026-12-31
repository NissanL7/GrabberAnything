import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInstallationChecks } from '../src/core/healthcheck.js';
import { generateTempCredentials, fetchProviderDomains } from '../src/email/temp-mail.js';
import { handleMcpMessage } from '../src/mcp/server.js';
import { parseArgs } from '../src/cli.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function withFakeProvider(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    server.close();
  }
}

test('installation checks pass without the MCP subprocess probe', async () => {
  const health = await runInstallationChecks({ probeMcp: false });
  assert.equal(health.ok, true);
  assert.equal(health.schema, 'grabberanything/healthcheck/v1');
  const byId = Object.fromEntries(health.checks.map((c) => [c.id, c]));
  assert.equal(byId['node-version'].status, 'pass');
  assert.equal(byId['entry-files'].status, 'pass');
  assert.equal(byId['dependency-cheerio'].status, 'pass');
  assert.equal(byId['version-consistency'].status, 'pass');
  assert.equal(byId['mcp-stdio-probe'].status, 'pass');
  assert.ok(health.summary.total >= 8);
});

test('installation checks probe the MCP server like a real AI client', async () => {
  const health = await runInstallationChecks({ probeMcp: true, mcpTimeoutMs: 30000 });
  const probe = health.checks.find((c) => c.id === 'mcp-stdio-probe');
  assert.equal(probe.status, 'pass');
  assert.match(probe.detail, /11 tools/);
  assert.match(probe.detail, /grab_assets/);
  assert.match(probe.detail, /audit_grab/);
});

test('MCP doctor with deep:true includes installation checks; plain doctor does not', async () => {
  const lines = [];
  await handleMcpMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'doctor', arguments: { deep: true } } },
    (line) => lines.push(line),
  );
  const deep = JSON.parse(JSON.parse(lines[0]).result.content[0].text);
  assert.equal(deep.ok, true);
  assert.ok(Array.isArray(deep.data.installation.checks));
  assert.equal(deep.data.installation.ok, true);

  const plainLines = [];
  await handleMcpMessage(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'doctor', arguments: {} } },
    (line) => plainLines.push(line),
  );
  const plain = JSON.parse(JSON.parse(plainLines[0]).result.content[0].text);
  assert.equal(plain.data.installation, undefined);
});

test('CLI parses the check command and --no-mcp-probe', () => {
  assert.equal(parseArgs(['check']).command, 'check');
  const parsed = parseArgs(['check', '--no-mcp-probe']);
  assert.equal(parsed.command, 'check');
  assert.equal(parsed.options.probeMcp, false);
});

test('regression (E30): http.js contains no literal NUL byte and ships the cookie jar', async () => {
  const bytes = await readFile(path.join(ROOT, 'src', 'core', 'http.js'));
  assert.equal(bytes.includes(0), false, 'src/core/http.js must not contain NUL bytes (git treats the file as binary)');
  const text = bytes.toString('utf8');
  assert.match(text, /parseSetCookie/);
  assert.match(text, /\\u0000/);
});

test('regression (E03): empty provider domain list yields provider_no_domains, not invalid_option', () => {
  assert.throws(
    () => generateTempCredentials({ domains: [] }),
    (error) => error.code === 'provider_no_domains' && /provider returned an empty domain list/.test(error.message),
  );
  assert.throws(
    () => generateTempCredentials({ domains: ['not a domain'] }),
    (error) => error.code === 'invalid_option',
  );
});

test('regression (E04): provider 429 responses are retried with backoff, then succeed', async () => {
  let hits = 0;
  await withFakeProvider((req, res) => {
    hits++;
    if (hits === 1) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
      res.end('{"error":"slow down"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ 'hydra:member': [{ domain: 'mail.example' }] }));
  }, async (base) => {
    const domains = await fetchProviderDomains(base, { rateLimitBaseDelayMs: 1 });
    assert.deepEqual(domains, ['mail.example']);
    assert.equal(hits, 2);
  });
});

test('regression (E04): persistent 429 fails as provider_http_429 after the retry budget', async () => {
  let hits = 0;
  await withFakeProvider((req, res) => {
    hits++;
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end('');
  }, async (base) => {
    await assert.rejects(
      () => fetchProviderDomains(base, { maxRateLimitRetries: 1, rateLimitBaseDelayMs: 1 }),
      (error) => error.code === 'provider_http_429' && error.status === 429 && /rate limited/.test(error.message),
    );
    assert.equal(hits, 2);
  });
});
