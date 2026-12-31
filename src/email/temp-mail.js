/**
 * Temporary-mail support: local address/password generation (compatible with
 * the `saved_emails.txt` format popularized by universityofkalilinux/
 * tempmail_generator — reimplemented independently here; that repository has
 * no license file, so no code was copied) plus a reception client for
 * providers that publish an API for exactly this (mail.tm style:
 * GET /domains, POST /accounts, POST /token, GET /messages, GET /sources/:id).
 *
 * Honest limits, mirroring the reference tool's own README tip:
 * - A locally generated address alone cannot receive anything. The default
 *   generator domains (example.com, testmail.com, temp.org) only receive
 *   mail if you own those domains and their MX records.
 * - Actual reception requires a provider mailbox created through its public
 *   API (or your own mail server). Use providers as their terms/API intend,
 *   for your own testing/privacy mailboxes — not to bypass another
 *   service's signup, sign-in, paywall, or bot controls.
 * - Passwords/tokens are never included in results or manifests produced by
 *   the inbox-grabbing functions. `saved_emails.txt` is plaintext by design
 *   (format compatibility); treat it like a private credentials file.
 */
import { randomInt, createHash } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { classifyUrl, extensionOf } from '../formats/detect.js';
import { relativeAssetPath, resolveInside } from '../core/paths.js';

export const DEFAULT_TEMP_DOMAINS = Object.freeze(['example.com', 'testmail.com', 'temp.org']);
export const DEFAULT_PROVIDER_BASE_URL = 'https://api.mail.tm';
export const TEMP_CREDENTIALS_FILE = 'saved_emails.txt';

const USERNAME_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
// Deliberately no comma/quote/newline: credentials persist as `email,password`.
const PASSWORD_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()';

function tempError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function randomString(chars, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += chars[randomInt(chars.length)];
  return out;
}

function normalizeDomains(domains) {
  const raw = (Array.isArray(domains) ? domains : String(domains || '').split(','))
    .map((d) => String(d).trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
  if (!raw.length) {
    // Distinct from "the user passed garbage": an EMPTY list almost always
    // means a provider returned zero domains (mail.tm currently does this),
    // which is a provider-side condition, not a configuration error.
    throw tempError(
      'provider_no_domains',
      'No email domains available: the provider returned an empty domain list. This is provider-side (no active domain to create a mailbox on right now), not a configuration error. Retry later, or pass --provider <api-url> for another mail.tm-compatible provider, or supply your own domain with --domain if you control its MX records.',
    );
  }
  const list = raw.filter((d) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(d));
  if (!list.length) {
    throw tempError('invalid_option', `No usable email domain in ${JSON.stringify(domains)}; expected like "mail.example"`);
  }
  return [...new Set(list)];
}

function clampedLength(value, fallback, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(1, n));
}

/** Generate one temp address + password locally (no network involved). */
export function generateTempCredentials({ domains = DEFAULT_TEMP_DOMAINS, usernameLength = 10, passwordLength = 12 } = {}) {
  const domainList = normalizeDomains(domains);
  const domain = domainList[randomInt(domainList.length)];
  const username = randomString(USERNAME_CHARS, clampedLength(usernameLength, 10, 64));
  const password = randomString(PASSWORD_CHARS, clampedLength(passwordLength, 12, 128));
  return { address: `${username}@${domain}`, domain, password };
}

function assertCsvSafe(field, label) {
  if (typeof field !== 'string' || !field || /[,\r\n]/.test(field)) {
    throw tempError('invalid_option', `${label} must be a non-empty string without commas or newlines`);
  }
}

/**
 * Append to a `saved_emails.txt`-format credentials file (email,password per
 * line). The lines are plaintext passwords, so on POSIX the file is kept
 * owner-only: new files are created mode 0o600, and pre-existing files are
 * tightened to 0o600 on append (best effort — e.g. filesystems without
 * POSIX modes simply skip the chmod).
 */
export async function appendTempCredentials(filePath, { address, password }) {
  assertCsvSafe(address, 'address');
  assertCsvSafe(password, 'password');
  const target = path.resolve(filePath || TEMP_CREDENTIALS_FILE);
  await mkdir(path.dirname(target), { recursive: true });
  await appendFile(target, `${address},${password}\n`, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try { await chmod(target, 0o600); } catch { /* best effort only */ }
  }
  return target;
}

/** Load a credentials file; malformed lines are skipped, a missing file yields []. */
export async function loadTempCredentials(filePath = TEMP_CREDENTIALS_FILE) {
  let text;
  try {
    text = await readFile(path.resolve(filePath), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const credentials = [];
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(',');
    if (parts.length === 2 && parts[0].trim() && parts[1].trim()) {
      credentials.push({ address: parts[0].trim(), password: parts[1].trim() });
    }
  }
  return credentials;
}

export async function clearTempCredentials(filePath = TEMP_CREDENTIALS_FILE) {
  await rm(path.resolve(filePath), { force: true });
}

// ---------------------------------------------------------------------------
// Provider API client (mail.tm-style documented public API)
// ---------------------------------------------------------------------------

function providerUrl(baseUrl, pathname) {
  if (/^https?:\/\//i.test(pathname)) return pathname;
  return `${String(baseUrl).replace(/\/+$/, '')}/${String(pathname).replace(/^\/+/, '')}`;
}

async function providerFetch(url, { method = 'GET', token, body, timeoutMs = 20000, fetchImpl = fetch } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, timeoutMs));
  try {
    return await fetchImpl(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMs(headers, capMs = 120000) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, capMs);
  const when = Date.parse(raw);
  return Number.isFinite(when) ? Math.min(Math.max(0, when - Date.now()), capMs) : null;
}

async function providerJson(baseUrl, pathname, options = {}) {
  const url = providerUrl(baseUrl, pathname);
  // Providers rate-limit (e.g. mail.tm: ~40 req/60s on some endpoints, plus
  // account-creation limits). A 429 is a "wait a moment" signal, not a hard
  // failure: honor Retry-After when present, otherwise back off
  // exponentially under a small retry budget instead of failing the grab.
  const maxRateLimitRetries = options.maxRateLimitRetries ?? 3;
  const baseDelayMs = options.rateLimitBaseDelayMs ?? 1000;
  let lastRetryAfterMs = null;
  let text;
  for (let attempt = 0; ; attempt++) {
    const res = await providerFetch(url, options);
    text = await res.text();
    if (res.status === 429 && attempt < maxRateLimitRetries) {
      lastRetryAfterMs = retryAfterMs(res.headers);
      const delay = lastRetryAfterMs ?? Math.min(baseDelayMs * 2 ** attempt, 30000);
      await sleep(delay);
      continue;
    }
    if (!res.ok) {
      const rateLimited = res.status === 429;
      throw tempError(
        `provider_http_${res.status}`,
        `Provider request failed: ${options.method || 'GET'} ${url} -> HTTP ${res.status}${rateLimited ? ' (rate limited by the provider; wait and retry — polling loops should be spaced out)' : ''}${text ? `: ${text.slice(0, 300)}` : ''}`,
        { status: res.status, ...(rateLimited ? { retryAfterMs: retryAfterMs(res.headers) ?? lastRetryAfterMs } : {}) },
      );
    }
    break;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw tempError('provider_invalid_json', `Provider returned non-JSON for ${url}`);
  }
}

function hydraMembers(json) {
  if (Array.isArray(json)) return json;
  if (Array.isArray(json?.['hydra:member'])) return json['hydra:member'];
  if (Array.isArray(json?.member)) return json.member;
  if (Array.isArray(json?.messages)) return json.messages;
  return [];
}

function hydraNext(json) {
  const next = json?.['hydra:view']?.['hydra:next'] || json?.view?.next || null;
  return typeof next === 'string' && next ? next : null;
}

function normalizeFrom(from) {
  if (!from) return null;
  if (typeof from === 'string') return from;
  return from.address || from.name || null;
}

function normalizeMessageSummary(member) {
  return {
    id: member.id,
    subject: member.subject ?? null,
    from: normalizeFrom(member.from),
    hasAttachments: Boolean(member.hasAttachments || member.attachments?.length),
    attachments: Array.isArray(member.attachments) ? member.attachments : [],
  };
}

/** List domains a provider accepts for new mailboxes (GET /domains). */
export async function fetchProviderDomains(baseUrl = DEFAULT_PROVIDER_BASE_URL, options = {}) {
  const domains = [];
  let next = '/domains';
  for (let page = 0; page < 5 && next; page++) {
    const json = await providerJson(baseUrl, next, options);
    for (const member of hydraMembers(json)) {
      if (typeof member?.domain === 'string' && member.domain) domains.push(member.domain);
      else if (typeof member === 'string' && member) domains.push(member);
    }
    next = hydraNext(json);
  }
  return domains;
}

export async function getProviderToken({ baseUrl = DEFAULT_PROVIDER_BASE_URL, address, password, timeoutMs, fetchImpl } = {}) {
  const json = await providerJson(baseUrl, '/token', { method: 'POST', body: { address, password }, timeoutMs, fetchImpl });
  if (!json?.token) throw tempError('provider_invalid_response', 'Provider token response did not include a token');
  return json.token;
}

/** Create a mailbox at the provider, then obtain its access token. */
export async function createProviderMailbox({ baseUrl = DEFAULT_PROVIDER_BASE_URL, address, password, timeoutMs, fetchImpl } = {}) {
  const account = await providerJson(baseUrl, '/accounts', { method: 'POST', body: { address, password }, timeoutMs, fetchImpl });
  const token = await getProviderToken({ baseUrl, address, password, timeoutMs, fetchImpl });
  return { address, accountId: account?.id ?? null, token };
}

/** Token for an existing mailbox, creating it first when asked and missing. */
export async function openProviderMailbox({ baseUrl = DEFAULT_PROVIDER_BASE_URL, address, password, createIfMissing = false, timeoutMs, fetchImpl } = {}) {
  if (!address || !password) throw tempError('invalid_option', 'address and password are required');
  try {
    const token = await getProviderToken({ baseUrl, address, password, timeoutMs, fetchImpl });
    return { token, accountId: null };
  } catch (error) {
    if (createIfMissing && [401, 404, 422].includes(error.status)) {
      const created = await createProviderMailbox({ baseUrl, address, password, timeoutMs, fetchImpl });
      return { token: created.token, accountId: created.accountId };
    }
    throw error;
  }
}

function hydraTotalItems(json) {
  const total = json?.['hydra:totalItems'] ?? json?.totalItems;
  return Number.isInteger(total) && total >= 0 ? total : null;
}

/**
 * List message summaries with pagination accounting (GET /messages).
 * Returns { messages, totalItems, truncated, pagesFetched }: `truncated`
 * is true when the provider reports more messages than were fetched
 * (hydra:totalItems), when the 10-page cap stopped pagination with more
 * pages available, or when maxMessages sliced the result — so callers can
 * surface it instead of silently presenting a partial inbox as complete.
 */
export async function listProviderMessagesDetailed({ baseUrl = DEFAULT_PROVIDER_BASE_URL, token, maxMessages = 50, timeoutMs, fetchImpl } = {}) {
  const messages = [];
  let next = '/messages';
  let totalItems = null;
  let pagesFetched = 0;
  for (let page = 0; page < 10 && next && messages.length < maxMessages; page++) {
    const json = await providerJson(baseUrl, next, { token, timeoutMs, fetchImpl });
    pagesFetched++;
    if (totalItems === null) totalItems = hydraTotalItems(json);
    for (const member of hydraMembers(json)) messages.push(normalizeMessageSummary(member));
    next = hydraNext(json);
  }
  const sliced = messages.slice(0, maxMessages);
  const truncated = (totalItems !== null && totalItems > sliced.length)
    || (pagesFetched >= 10 && next !== null)
    || messages.length > maxMessages;
  return { messages: sliced, totalItems, truncated, pagesFetched };
}

/** List message summaries (GET /messages, following pagination up to maxMessages). */
export async function listProviderMessages(options = {}) {
  return (await listProviderMessagesDetailed(options)).messages;
}

export async function fetchProviderMessageDetail({ baseUrl = DEFAULT_PROVIDER_BASE_URL, token, id, timeoutMs, fetchImpl } = {}) {
  const json = await providerJson(baseUrl, `/messages/${encodeURIComponent(String(id))}`, { token, timeoutMs, fetchImpl });
  return {
    id: json.id ?? id,
    subject: json.subject ?? null,
    from: normalizeFrom(json.from),
    attachments: Array.isArray(json.attachments) ? json.attachments : [],
  };
}

/** Raw RFC 822 source of one message (GET /sources/:id) — saved byte-for-byte as .eml. */
export async function fetchProviderMessageSource({ baseUrl = DEFAULT_PROVIDER_BASE_URL, token, id, timeoutMs = 20000, fetchImpl = fetch } = {}) {
  const url = providerUrl(baseUrl, `/sources/${encodeURIComponent(String(id))}`);
  const res = await providerFetch(url, { token, timeoutMs, fetchImpl });
  const text = await res.text();
  if (!res.ok) {
    throw tempError(`provider_http_${res.status}`, `Provider source request failed: GET ${url} -> HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`, { status: res.status });
  }
  return text;
}

/** Attachment download reference across provider dialects (camelCase, snake_case, or id-based). */
function attachmentDownloadRef(attachment) {
  return attachment?.downloadUrl || attachment?.download_url || attachment?.downloadURL || null;
}

export async function downloadProviderAttachment({ baseUrl = DEFAULT_PROVIDER_BASE_URL, token, attachment, timeoutMs = 20000, fetchImpl = fetch } = {}) {
  const pathname = attachmentDownloadRef(attachment) || (attachment?.id ? `/attachments/${encodeURIComponent(String(attachment.id))}` : null);
  if (!pathname) throw tempError('invalid_option', 'Attachment has no download URL (downloadUrl/download_url) and no id');
  const res = await providerFetch(providerUrl(baseUrl, pathname), { token, timeoutMs, fetchImpl });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw tempError(`provider_http_${res.status}`, `Attachment download failed: ${pathname} -> HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`, { status: res.status });
  }
  return { buffer: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') || '' };
}

/** Poll until at least one message exists or the total wait elapses. */
export async function waitForProviderMessages({
  baseUrl = DEFAULT_PROVIDER_BASE_URL, address, password, createIfMissing = false,
  timeoutMs = 120000, intervalMs = 5000, maxMessages = 50, fetchImpl,
} = {}) {
  const { token } = await openProviderMailbox({ baseUrl, address, password, createIfMissing, fetchImpl });
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const messages = await listProviderMessages({ baseUrl, token, maxMessages, fetchImpl });
    if (messages.length) return messages;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return [];
    await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(10, intervalMs), remaining)));
  }
}

async function writeAtomicFile(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await writeFile(temporary, data);
  await rename(temporary, file);
}

/**
 * Grab a provider mailbox: authenticate (creating the mailbox first when
 * `createIfMissing`), list messages, save each raw source as .eml plus its
 * attachments, and write a manifest. Passwords/tokens never appear in the
 * return value or manifest.
 */
export async function grabTempInbox({
  baseUrl = DEFAULT_PROVIDER_BASE_URL, address, password, outDir = './grabbed/temp-inbox',
  timeoutMs = 20000, maxMessages = 50, createIfMissing = false, dryRun = false, fetchImpl,
  watchSeconds = 0, watchIntervalMs = 5000,
} = {}) {
  const { token, accountId } = await openProviderMailbox({ baseUrl, address, password, createIfMissing, timeoutMs, fetchImpl });
  const root = path.resolve(outDir);
  const limitations = [];
  const unknowns = [];
  const messages = [];
  let listed = await listProviderMessagesDetailed({ baseUrl, token, maxMessages, timeoutMs, fetchImpl });
  if (watchSeconds > 0) {
    // Poll until mail appears or the watch window elapses. An empty result
    // after waiting is a race, not proof of "no mail will arrive": record
    // it as an explicit limitation so ok:true/0-messages is never misread.
    const deadline = Date.now() + Math.max(0, watchSeconds * 1000);
    while (listed.messages.length === 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(Math.max(10, watchIntervalMs), remaining));
      listed = await listProviderMessagesDetailed({ baseUrl, token, maxMessages, timeoutMs, fetchImpl });
    }
    if (listed.messages.length === 0) {
      limitations.push({
        code: 'watch_window_empty',
        message: `Watch window (${watchSeconds}s) ended with no messages. Mail arriving later is not included — re-run with a longer --watch-seconds if you expect mail.`,
        watchSeconds,
      });
    }
  }
  const summaries = listed.messages;
  if (summaries.length === 0 && !(watchSeconds > 0)) {
    // A legitimately empty mailbox is a successful grab, but "0 messages"
    // without waiting is ambiguous — mail may simply not have arrived yet.
    // Say so as an explicit unknown instead of letting ok:true imply
    // "definitely no mail".
    unknowns.push({
      code: 'empty_result_ambiguous',
      message: '0 messages fetched without a watch window: the mailbox may be empty, or mail may not have arrived yet. Use watchSeconds/--watch-seconds to wait for delivery before concluding it is empty.',
    });
  }
  if (listed.truncated) {
    limitations.push({
      code: 'messages_truncated',
      message: `Provider reports ${listed.totalItems ?? 'more'} message(s) but only ${summaries.length} were fetched within the pagination/maxMessages caps. Raise maxMessages to fetch the rest.`,
      totalItems: listed.totalItems,
      fetched: summaries.length,
    });
  }
  for (const summary of summaries) {
    let sourceText;
    try {
      sourceText = await fetchProviderMessageSource({ baseUrl, token, id: summary.id, timeoutMs, fetchImpl });
    } catch (error) {
      limitations.push({ code: 'message_fetch_failed', message: `Could not fetch message ${summary.id}: ${error.message}`, id: summary.id, cause: error.code || 'provider_error' });
      continue;
    }
    let detail = summary;
    try {
      detail = await fetchProviderMessageDetail({ baseUrl, token, id: summary.id, timeoutMs, fetchImpl });
    } catch (error) {
      limitations.push({ code: 'message_detail_failed', message: `Could not fetch attachment list for ${summary.id}: ${error.message}`, id: summary.id, cause: error.code || 'provider_error' });
    }
    const buffer = Buffer.from(sourceText, 'utf8');
    const sourceUrl = providerUrl(baseUrl, `/sources/${encodeURIComponent(String(summary.id))}`);
    const rel = relativeAssetPath(sourceUrl, 'email', 'eml');
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const attachments = [];
    for (const attachment of detail.attachments || []) {
      const filename = attachment.filename || 'attachment';
      try {
        const downloaded = await downloadProviderAttachment({ baseUrl, token, attachment, timeoutMs, fetchImpl });
        const classified = classifyUrl(`https://provider.invalid/${filename}`);
        const category = classified.category === 'other' || classified.category === 'unknown' ? 'data' : classified.category;
        const ext = extensionOf(`https://provider.invalid/${filename}`) || classified.format || 'bin';
        const downloadRef = attachmentDownloadRef(attachment);
        const attUrl = downloadRef && /^https?:\/\//i.test(downloadRef)
          ? downloadRef
          : providerUrl(baseUrl, `/attachments/${encodeURIComponent(String(attachment.id || filename))}`);
        const attRel = relativeAssetPath(attUrl, category, ext === 'unknown' ? 'bin' : ext);
        if (!dryRun) await writeAtomicFile(resolveInside(root, attRel), downloaded.buffer);
        attachments.push({
          filename, path: attRel, bytes: downloaded.buffer.length,
          sha256: createHash('sha256').update(downloaded.buffer).digest('hex'),
          status: dryRun ? 'planned' : 'downloaded',
        });
      } catch (error) {
        limitations.push({ code: 'attachment_fetch_failed', message: `Could not download attachment ${filename} of ${summary.id}: ${error.message}`, id: summary.id, cause: error.code || 'provider_error' });
      }
    }
    if (!dryRun) await writeAtomicFile(resolveInside(root, rel), buffer);
    messages.push({
      id: summary.id,
      subject: detail.subject ?? summary.subject ?? null,
      from: detail.from ?? summary.from ?? null,
      path: rel,
      bytes: buffer.length,
      sha256,
      status: dryRun ? 'planned' : 'downloaded',
      attachments,
    });
  }
  const manifest = {
    schema: 'grabberanything/temp-inbox-manifest/v1',
    generatedAt: new Date().toISOString(),
    ok: limitations.length === 0,
    provider: baseUrl,
    address,
    accountId: accountId ?? null,
    stats: {
      messages: messages.length,
      attachments: messages.reduce((sum, m) => sum + m.attachments.length, 0),
      limitations: limitations.length,
      providerTotalItems: listed.totalItems,
      truncated: listed.truncated,
    },
    messages,
    limitations,
    unknowns,
  };
  let manifestPath = null;
  if (!dryRun) {
    manifestPath = path.join(root, 'manifest.json');
    await writeAtomicFile(manifestPath, JSON.stringify(manifest, null, 2));
  }
  return {
    ok: manifest.ok,
    provider: baseUrl,
    address,
    accountId: accountId ?? null,
    outDir: root,
    manifestPath,
    messages,
    limitations,
    unknowns,
    stats: manifest.stats,
  };
}
