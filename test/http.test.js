import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { parseRobots, robotsAllows, mapConcurrent, HttpClient } from '../src/core/http.js';

test('robots parser supports consecutive agents, wildcards, and allow precedence', () => {
  const rules = parseRobots('User-agent: foo\nUser-agent: bar\nDisallow: /*.pdf$\nAllow: /public/file.pdf\n', 'foo');
  assert.equal(robotsAllows(rules, 'https://x.test/a.pdf'), false);
  assert.equal(robotsAllows(rules, 'https://x.test/public/file.pdf'), true);
  const specific = parseRobots('User-agent: *\nDisallow: /\nUser-agent: foo\nAllow: /\n', 'foo');
  assert.equal(robotsAllows(specific, 'https://x.test/anything'), true);
});

test('cookie jar persists session cookies with path scoping and explicit-header precedence', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', ...(req.url === '/set' ? { 'set-cookie': ['scoped=1; Path=/sub', 'root=2; Path=/'] } : {}) });
    res.end(req.headers.cookie || 'none');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = new HttpClient({ userAgent: 'test-agent', timeout: 5000, retries: 0, respectRobots: false });
  try {
    await client.getBuffer(`${base}/set`);
    const root = (await client.getBuffer(`${base}/other`)).buffer.toString('utf8');
    assert.equal(root, 'root=2');
    const scoped = (await client.getBuffer(`${base}/sub/page`)).buffer.toString('utf8');
    assert.match(scoped, /scoped=1/);
    assert.match(scoped, /root=2/);
    const explicit = (await client.getBuffer(`${base}/other`, { headers: { Cookie: 'root=override' } })).buffer.toString('utf8');
    assert.equal(explicit, 'root=override');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('concurrent mapping preserves input order and captures failures', async () => {
  const results = await mapConcurrent([1, 2, 3], 2, async (value) => {
    if (value === 2) throw new Error('bad');
    return value * 2;
  });
  assert.equal(results[0].value, 2);
  assert.equal(results[1].ok, false);
  assert.equal(results[2].value, 6);
});
