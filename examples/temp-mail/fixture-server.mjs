// Local fixture that mimics the structure of a disposable-inbox page such as
// temp-mail.org: a static shell, an import map, a module script that polls a
// JSON inbox endpoint, message HTML bodies, and `.eml` downloads. Like the
// real thing, it requires a session: GET / sets a mailbox cookie and the API
// plus message download return 401 without it — the flow GrabberAnything's
// cookie jar now handles. It exists so the email/inbox grabbing flow can be
// tried offline. It is not affiliated with temp-mail.org and contains no
// data from it.
//
// Usage: node examples/temp-mail/fixture-server.mjs   (PORT env to override)
import http from 'node:http';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9wAAAAABJRU5ErkJggg==',
  'base64',
);

const EML = [
  'Return-Path: <sender@example.test>',
  'From: Sender <sender@example.test>',
  'To: someone@inbox.example.test',
  'Subject: Welcome to your temporary inbox',
  'Date: Thu, 31 Dec 2026 12:00:00 +0000',
  'MIME-Version: 1.0',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<html><body><p>Hi</p><img src="/img/logo.png">',
  '<a href="/attachments/report.pdf">report</a></body></html>',
  '',
].join('\r\n');

const INBOX_JSON = JSON.stringify({
  messages: [{
    id: 1,
    from: 'sender@example.test',
    subject: 'Welcome to your temporary inbox',
    download_url: '/mail/welcome.eml',
    html: '<p>Hi</p><img src="/img/logo.png"><a href="/attachments/report.pdf">report</a>',
    attachments: [{ filename: 'welcome.eml', url: '/mail/welcome.eml' }],
  }],
}, null, 2);

const PAGE = `<!doctype html>
<html><head><title>Fixture temporary inbox</title>
<link rel="stylesheet" href="/assets/site.css">
<script type="importmap">{"imports":{"@fixture/inbox":"/assets/inbox-client"}}</script>
</head><body>
<h1>Your temporary address</h1>
<p>someone@inbox.example.test</p>
<table><thead><tr><th>Sender</th><th>Subject</th><th>View</th></tr></thead>
<tbody id="inbox"><tr><td colspan="3">Your inbox is empty — waiting for incoming emails</td></tr></tbody></table>
<a href="/mail/welcome.eml" download>Download welcome message (.eml)</a>
<script type="module" src="/assets/app.js"></script>
</body></html>`;

const routes = {
  '/': ['text/html', PAGE],
  '/assets/site.css': ['text/css', '.hero { background: url(/img/logo.png); }'],
  '/assets/app.js': ['text/javascript', [
    'const one = `/api/mail/${1}`;', // template prefix -> /api/mail endpoint
    'fetch("/api/inbox").then((r) => r.json()).then((data) => {',
    '  document.querySelector("#inbox").textContent = data.messages[0].subject + one;',
    '});',
  ].join('\n')],
  '/assets/inbox-client': ['text/javascript', 'export const api = "/api/inbox";'],
  '/api/inbox': ['application/json', INBOX_JSON],
  '/api/mail': ['application/json', INBOX_JSON],
  '/mail/welcome.eml': ['message/rfc822', EML],
  '/img/logo.png': ['image/png', PNG],
  '/attachments/report.pdf': ['application/pdf', Buffer.from('%PDF-1.4 fixture report')],
};

function hasMailboxCookie(req) {
  return /(?:^|;\s*)mailbox=fixture-session(?:;|$)/.test(req.headers.cookie || '');
}

const server = http.createServer((req, res) => {
  const send = (status, type, body, extra = {}) => {
    res.writeHead(status, { 'content-type': type, ...extra });
    res.end(body);
  };
  if (req.url === '/') {
    // Real temp-mail sites issue the mailbox session cookie on page load.
    return send(200, 'text/html', PAGE, { 'set-cookie': 'mailbox=fixture-session; Path=/; HttpOnly' });
  }
  if (['/api/inbox', '/api/mail', '/mail/welcome.eml'].includes(req.url) && !hasMailboxCookie(req)) {
    return send(401, 'application/json', JSON.stringify({ error: 'mailbox session required' }));
  }
  const route = routes[req.url];
  if (!route) { res.writeHead(404); res.end('not found'); return; }
  send(200, route[0], route[1]);
});

const port = Number(process.env.PORT || 8765);
server.listen(port, '127.0.0.1', () => {
  console.log(`Fixture inbox listening on http://127.0.0.1:${port}/`);
  console.log(`Try: node src/cli.js discover http://127.0.0.1:${port}/ --types email,data,texture,document --json`);
});
