import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { classifyUrl, sniff } from '../src/formats/detect.js';
import { extractHtmlAssets, extractJsAssets, extractManifestAssets, matchesTypes } from '../src/discovery/extract.js';
import { grab, grabUrl } from '../src/core/crawler.js';
import { formatCatalog } from '../src/core/target.js';
import { withServer, withTempDir, route } from './helpers.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9wAAAAABJRU5ErkJggg==', 'base64');
const EML = [
  'Return-Path: <sender@example.test>',
  'From: Sender <sender@example.test>',
  'To: someone@inbox.example.test',
  'Subject: Welcome to your temporary inbox',
  'Date: Thu, 31 Dec 2026 12:00:00 +0000',
  'MIME-Version: 1.0',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<html><body><p>Hi</p><img src="/img/logo.png"><a href="/attachments/report.pdf">report</a></body></html>',
  '',
].join('\r\n');

test('email extensions classify as the email category', () => {
  assert.deepEqual([classifyUrl('https://inbox.test/mail/a.eml').category, classifyUrl('https://inbox.test/mail/a.eml').format], ['email', 'eml']);
  assert.equal(classifyUrl('https://inbox.test/a.mbox').category, 'email');
  assert.equal(classifyUrl('https://inbox.test/a.msg').category, 'email');
  assert.equal(classifyUrl('https://inbox.test/a.emlx').category, 'email');
  assert.equal(classifyUrl('https://inbox.test/invite.ics').category, 'data');
});

test('content sniffing recognizes RFC 822 and mbox payloads without a suffix', () => {
  const byContent = sniff(Buffer.from(EML), 'https://inbox.test/mail/download/42');
  assert.equal(byContent.format, 'eml');
  assert.equal(byContent.category, 'email');
  const mbox = sniff(Buffer.from(`From sender@example.test Thu Dec 31 12:00:00 2026\n${EML}`), 'https://inbox.test/export');
  assert.equal(mbox.format, 'mbox');
  assert.equal(mbox.category, 'email');
  assert.equal(sniff(Buffer.from('hello'), 'https://inbox.test/download/42', 'message/rfc822').category, 'email');
  // A lone "Subject:" mention in prose is not a message.
  assert.notEqual(sniff(Buffer.from('Hello,\nSubject: lines\nFrom: the manual\n'), 'https://inbox.test/page').format, 'eml');
});

test('type aliases mail/message select the email category', () => {
  assert.equal(matchesTypes('email', ['mail']), true);
  assert.equal(matchesTypes('email', ['message']), true);
  assert.equal(matchesTypes('email', ['model']), false);
  assert.ok(formatCatalog().assetCategories.includes('email'));
});

test('HTML extraction keeps import maps and extensionless download links', () => {
  const result = extractHtmlAssets(`
    <script type="importmap">{"imports":{"@inbox/client":"/assets/inbox-client"}}</script>
    <link rel="modulepreload" href="/assets/inbox-client.js">
    <a href="/mail/download/42" download>Download message</a>
    <a href="/attachments/export/7">Attachment export</a>
    <a href="/about">About</a>
  `, 'https://inbox.test/', { crawlPages: true });
  const urls = result.assets.map((asset) => asset.url);
  assert.ok(urls.includes('https://inbox.test/assets/inbox-client'));
  assert.ok(urls.includes('https://inbox.test/assets/inbox-client.js'));
  assert.ok(urls.includes('https://inbox.test/mail/download/42'));
  assert.ok(urls.includes('https://inbox.test/attachments/export/7'));
  assert.ok(!urls.includes('https://inbox.test/about'));
  assert.ok(result.pages.some((page) => page.url === 'https://inbox.test/about'));
});

test('JS extraction finds polled inbox API endpoints, including template prefixes', () => {
  const assets = extractJsAssets([
    'fetch("/api/inbox").then((r) => r.json());',
    'const one = `/api/mail/${id}`;',
    'axios.get("/mail/download/9");',
    'fetch("/unrelated/navigation");',
  ].join('\n'), 'https://inbox.test/assets/app.js');
  const byUrl = new Map(assets.map((asset) => [asset.url, asset]));
  assert.equal(byUrl.get('https://inbox.test/api/inbox')?.category, 'data');
  assert.equal(byUrl.get('https://inbox.test/api/inbox')?.format, 'json');
  assert.ok(byUrl.has('https://inbox.test/api/mail'));
  assert.ok(byUrl.has('https://inbox.test/mail/download/9'));
  assert.ok(!byUrl.has('https://inbox.test/unrelated/navigation'));
});

test('inbox JSON payloads expose message downloads and HTML-body assets', () => {
  const payload = JSON.stringify({
    messages: [{
      id: 42,
      subject: 'Welcome',
      download_url: '/mail/download/42',
      html: '<p>Hi</p><img src="/img/logo.png"><a href="/attachments/report.pdf">report</a>',
      attachments: [{ filename: 'welcome.eml', url: '/mail/welcome.eml' }],
    }],
  });
  const assets = extractManifestAssets(payload, 'https://inbox.test/api/inbox', 'json');
  const urls = assets.map((asset) => asset.url);
  assert.ok(urls.includes('https://inbox.test/mail/download/42'));
  assert.ok(urls.includes('https://inbox.test/mail/welcome.eml'));
  assert.ok(urls.includes('https://inbox.test/img/logo.png'));
  assert.ok(urls.includes('https://inbox.test/attachments/report.pdf'));
  assert.equal(assets.find((asset) => asset.url.endsWith('.eml'))?.category, 'email');
});

test('grabbing a temp-mail style inbox archives messages, API JSON, and body assets', async () => {
  const inboxJson = JSON.stringify({
    messages: [{
      id: 1,
      subject: 'Welcome to your temporary inbox',
      download_url: '/mail/welcome.eml',
      html: '<p>Hi</p><img src="/img/logo.png">',
      attachments: [{ filename: 'welcome.eml', url: '/mail/welcome.eml' }],
    }],
  });
  const routes = {
    '/': route('text/html', [
      '<link rel="stylesheet" href="/assets/site.css">',
      '<script type="module" src="/assets/app.js"></script>',
      '<a href="/mail/welcome.eml" download>Download (.eml)</a>',
    ].join('')),
    '/assets/app.js': route('text/javascript', 'fetch("/api/inbox").then((r) => r.json());'),
    '/assets/site.css': route('text/css', '.hero { background: url(/img/logo.png); }'),
    '/api/inbox': route('application/json', inboxJson),
    '/mail/welcome.eml': route('message/rfc822', EML),
    '/img/logo.png': route('image/png', PNG),
    '/attachments/report.pdf': route('application/pdf', Buffer.from('%PDF-1.4 fake')),
  };
  await withTempDir(async (outDir) => {
    await withServer(routes, async (base) => {
      const result = await grab(`${base}/`, {
        outDir, retries: 0, respectRobots: false, types: ['email', 'data', 'texture', 'document'],
      });
      assert.equal(result.ok, true, JSON.stringify(result.data?.limitations));
      const urls = result.data.discovered.map((asset) => asset.url);
      assert.ok(urls.includes(`${base}/api/inbox`), urls.join(','));
      assert.ok(urls.includes(`${base}/mail/welcome.eml`), urls.join(','));
      const eml = result.data.assets.find((asset) => asset.url.endsWith('/mail/welcome.eml'));
      assert.equal(eml.status, 'downloaded');
      assert.equal(eml.category, 'email');
      assert.match(eml.path, /\/email\//);
      const saved = await readFile(path.join(outDir, eml.path), 'utf8');
      assert.match(saved, /Subject: Welcome to your temporary inbox/);
      assert.ok(result.data.assets.some((asset) => asset.url.endsWith('/api/inbox') && asset.status === 'downloaded'));
      assert.ok(result.data.assets.some((asset) => asset.url.endsWith('/attachments/report.pdf')));
    });
  });
});

test('JS extraction finds concatenated, constant, and EventSource inbox endpoints', () => {
  const assets = extractJsAssets([
    'fetch("/api/" + "inbox");',
    'const INBOX_API = "/api/mailbox/list";',
    'const stream = new EventSource("/api/inbox/stream");',
    'const label = "/apiary/bees";',
  ].join('\n'), 'https://inbox.test/assets/app.js');
  const urls = assets.map((asset) => asset.url);
  assert.ok(urls.includes('https://inbox.test/api/inbox'), urls.join(','));
  assert.ok(urls.includes('https://inbox.test/api/mailbox/list'), urls.join(','));
  assert.ok(urls.includes('https://inbox.test/api/inbox/stream'), urls.join(','));
  assert.ok(!urls.includes('https://inbox.test/apiary/bees'));
});

test('inbox JSON href/link fields are followed as message downloads', () => {
  const assets = extractManifestAssets(JSON.stringify({
    messages: [{ href: '/mail/download/7', link: '/mail/welcome2.eml' }],
  }), 'https://inbox.test/api/inbox', 'json');
  const urls = assets.map((asset) => asset.url);
  assert.ok(urls.includes('https://inbox.test/mail/download/7'), urls.join(','));
  assert.ok(urls.includes('https://inbox.test/mail/welcome2.eml'), urls.join(','));
});

test('session-cookie inbox: cookie jar and Referer carry the mailbox session', async () => {
  // Mirrors a real temp-mail site: the homepage issues the mailbox cookie,
  // the polled API and the .eml download reject requests without it, and
  // the API also expects the referring script page. Before the cookie-jar /
  // Referer fix every one of these returned 401/403 and the grab failed.
  const server = http.createServer((req, res) => {
    const send = (status, type, body, extra = {}) => { res.writeHead(status, { 'content-type': type, ...extra }); res.end(body); };
    const authed = /(?:^|;\s*)mailbox=sess-1(?:;|$)/.test(req.headers.cookie || '');
    if (req.url === '/') return send(200, 'text/html', '<script src="/assets/app.js"></script>', { 'set-cookie': 'mailbox=sess-1; Path=/; HttpOnly' });
    if (req.url === '/assets/app.js') return send(200, 'text/javascript', 'fetch("/api/inbox")');
    if (req.url === '/api/inbox') {
      if (!authed) return send(401, 'application/json', '{"error":"session required"}');
      if (!String(req.headers.referer || '').includes('/assets/app.js')) return send(403, 'application/json', '{"error":"referer required"}');
      return send(200, 'application/json', JSON.stringify({ messages: [{ subject: 'Hi', download_url: '/mail/welcome.eml' }] }));
    }
    if (req.url === '/mail/welcome.eml') {
      if (!authed) return send(401, 'text/plain', 'no session');
      return send(200, 'message/rfc822', EML);
    }
    return send(404, 'text/plain', 'not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await withTempDir(async (outDir) => {
      const result = await grab(`${base}/`, { outDir, retries: 0, respectRobots: false, types: ['email', 'data'] });
      assert.equal(result.ok, true, JSON.stringify(result.data?.limitations));
      const eml = result.data.assets.find((asset) => asset.url.endsWith('/mail/welcome.eml'));
      assert.equal(eml.status, 'downloaded');
      assert.equal(eml.category, 'email');
      assert.ok(result.data.assets.some((asset) => asset.url.endsWith('/api/inbox') && asset.status === 'downloaded'));
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('grab-url downloads a single .eml message as an email asset', async () => {
  const routes = { '/mail/welcome.eml': route('message/rfc822', EML) };
  await withTempDir(async (outDir) => {
    await withServer(routes, async (base) => {
      const result = await grabUrl(`${base}/mail/welcome.eml`, { outDir, retries: 0, respectRobots: false });
      assert.equal(result.ok, true);
      assert.equal(result.data.assets[0].category, 'email');
      assert.match(result.data.assets[0].path, /\/email\/.*\.eml$/);
    });
  });
});
