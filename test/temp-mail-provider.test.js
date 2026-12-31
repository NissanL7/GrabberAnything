import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  appendTempCredentials, clearTempCredentials, createProviderMailbox, fetchProviderDomains,
  generateTempCredentials, grabTempInbox, loadTempCredentials, waitForProviderMessages,
} from '../src/email/temp-mail.js';
import { handleMcpMessage, TOOL_DEFINITIONS } from '../src/mcp/server.js';
import { parseArgs } from '../src/cli.js';
import { withTempDir } from './helpers.js';

const EML = [
  'From: sender@example.test',
  'To: someone@mail.tm',
  'Subject: Your code is 123456',
  'Date: Thu, 31 Dec 2026 12:00:00 +0000',
  'MIME-Version: 1.0',
  'Content-Type: text/plain',
  '',
  'Your code: 123456',
  '',
].join('\r\n');
const PDF = Buffer.from('%PDF-1.4 provider attachment');

/** Faithful local stand-in for a mail.tm-style public provider API. */
async function startMockProvider() {
  const state = { accounts: new Map(), emptyPolls: 0, token: 'secret-token' };
  const server = http.createServer(async (req, res) => {
    const send = (status, obj, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type });
      res.end(typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj));
    };
    const readBody = () => new Promise((resolve) => {
      let data = '';
      req.on('data', (chunk) => { data += chunk; });
      req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
    });
    if (req.method === 'GET' && req.url === '/domains') {
      return send(200, { 'hydra:member': [{ domain: 'mail.tm' }, { domain: 'freshmail.pw' }], 'hydra:totalItems': 2 });
    }
    if (req.method === 'POST' && req.url === '/accounts') {
      const body = await readBody();
      if (state.accounts.has(body.address)) return send(422, { message: 'account exists' });
      state.accounts.set(body.address, { password: body.password, id: 'acc-1' });
      return send(201, { id: 'acc-1', address: body.address });
    }
    if (req.method === 'POST' && req.url === '/token') {
      const body = await readBody();
      const account = state.accounts.get(body.address);
      if (!account || account.password !== body.password) return send(401, { message: 'Invalid credentials' });
      return send(200, { token: state.token });
    }
    if (req.headers.authorization !== `Bearer ${state.token}`) return send(401, { message: 'unauthorized' });
    if (req.method === 'GET' && req.url === '/messages') {
      if (state.emptyPolls > 0) { state.emptyPolls--; return send(200, { 'hydra:member': [], 'hydra:totalItems': 0 }); }
      const has = state.accounts.size > 0;
      const member = has ? [{ id: 'm1', from: { address: 'sender@example.test' }, subject: 'Your code is 123456', hasAttachments: true }] : [];
      return send(200, { 'hydra:member': member, 'hydra:totalItems': member.length });
    }
    if (req.method === 'GET' && req.url === '/messages/m1') {
      return send(200, { id: 'm1', from: { address: 'sender@example.test' }, subject: 'Your code is 123456', attachments: [{ id: 'a1', filename: 'report.pdf', contentType: 'application/pdf', size: PDF.length }] });
    }
    if (req.method === 'GET' && req.url === '/sources/m1') return send(200, EML, 'text/plain');
    if (req.method === 'GET' && req.url === '/attachments/a1') return send(200, PDF, 'application/pdf');
    return send(404, { message: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, state, base: `http://127.0.0.1:${server.address().port}` };
}

async function withMock(run) {
  const ctx = await startMockProvider();
  try { return await run(ctx); } finally {
    ctx.server.closeAllConnections();
    await new Promise((resolve) => ctx.server.close(resolve));
  }
}

test('temp credential generator is saved_emails.txt compatible', async () => {
  const credentials = generateTempCredentials({ domains: ['mail.tm'] });
  assert.match(credentials.address, /^[a-z0-9]{10}@mail\.tm$/);
  assert.equal(credentials.password.length, 12);
  assert.ok(!/[,\r\n]/.test(credentials.password));
  assert.throws(() => generateTempCredentials({ domains: ['not a domain'] }), /No usable email domain/);
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'saved_emails.txt');
    await appendTempCredentials(file, credentials);
    await appendTempCredentials(file, { address: 'second@temp.org', password: 'pw2' });
    assert.ok((await readFile(file, 'utf8')).includes(`${credentials.address},${credentials.password}`));
    await appendFile(file, 'not-a-credential-line\n');
    const loaded = await loadTempCredentials(file);
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].address, credentials.address);
    assert.equal(loaded[0].password, credentials.password);
    await clearTempCredentials(file);
    assert.deepEqual(await loadTempCredentials(file), []);
  });
});

test('provider mailbox: domains, create, and grab .eml + attachment without leaking secrets', async () => {
  await withMock(async ({ base }) => {
    assert.deepEqual(await fetchProviderDomains(base), ['mail.tm', 'freshmail.pw']);
    const created = await createProviderMailbox({ baseUrl: base, address: 'someone@mail.tm', password: 'pw-123456' });
    assert.equal(created.accountId, 'acc-1');
    await withTempDir(async (outDir) => {
      const result = await grabTempInbox({ baseUrl: base, address: 'someone@mail.tm', password: 'pw-123456', outDir });
      assert.equal(result.ok, true, JSON.stringify(result.limitations));
      assert.equal(result.messages.length, 1);
      assert.match(await readFile(path.join(outDir, result.messages[0].path), 'utf8'), /Subject: Your code is 123456/);
      assert.equal(result.messages[0].attachments.length, 1);
      const pdf = await readFile(path.join(outDir, result.messages[0].attachments[0].path));
      assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
      const manifest = await readFile(path.join(outDir, 'manifest.json'), 'utf8');
      assert.ok(!manifest.includes('pw-123456'), 'manifest must not contain the password');
      assert.ok(!manifest.includes('secret-token'), 'manifest must not contain the token');
      assert.ok(!JSON.stringify(result).includes('pw-123456'), 'result must not echo the password');
    });
  });
});

test('grabTempInbox creates a missing mailbox only when asked', async () => {
  await withMock(async ({ base, state }) => {
    await withTempDir(async (outDir) => {
      const result = await grabTempInbox({ baseUrl: base, address: 'fresh@mail.tm', password: 'pw-999', outDir, createIfMissing: true });
      assert.equal(result.ok, true);
      assert.ok(state.accounts.has('fresh@mail.tm'));
      await assert.rejects(
        grabTempInbox({ baseUrl: base, address: 'ghost@mail.tm', password: 'nope', outDir }),
        /401/,
      );
    });
  });
});

test('waitForProviderMessages polls until mail arrives', async () => {
  await withMock(async ({ base, state }) => {
    state.accounts.set('wait@mail.tm', { password: 'pw', id: 'acc-9' });
    state.emptyPolls = 2;
    const messages = await waitForProviderMessages({ baseUrl: base, address: 'wait@mail.tm', password: 'pw', timeoutMs: 5000, intervalMs: 10 });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].id, 'm1');
  });
});

test('CLI temp-mail subcommand parses provider flags', () => {
  const { command, options, positional } = parseArgs(['temp-mail', 'inbox', '--create', '--provider', 'https://api.mail.tm', '--watch-seconds', '30', '--address', 'a@mail.tm']);
  assert.equal(command, 'temp-mail');
  assert.equal(positional[0], 'inbox');
  assert.equal(options.create, true);
  assert.equal(options.provider, 'https://api.mail.tm');
  assert.equal(options.watchSeconds, '30');
  assert.equal(options.address, 'a@mail.tm');
});

test('MCP generate_temp_address returns a usable temp credential', async () => {
  assert.equal(TOOL_DEFINITIONS.length, 11);
  const lines = [];
  await handleMcpMessage(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'generate_temp_address', arguments: { domains: ['mail.tm'] } } }),
    (line) => lines.push(JSON.parse(line)),
  );
  assert.equal(lines[0].result.isError, false);
  assert.match(lines[0].result.structuredContent.data.address, /@mail\.tm$/);
  assert.equal(typeof lines[0].result.structuredContent.data.password, 'string');
});
