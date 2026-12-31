/**
 * REA-inspired result envelope: every tool returns structured facts plus the
 * explicit limits of what was examined. An agent should never have to guess
 * whether a negative result means "not present" or "not inspected".
 *
 * Integrated from morluto/rea's evidence workflow (MIT; see
 * THIRD_PARTY_NOTICES.md): each envelope carries a stable `evidenceId`
 * content reference so summaries, audits, and follow-up calls can cite the
 * exact producer record instead of copying it around.
 */
import { createHash } from 'node:crypto';

/**
 * Stable content ID for an evidence record: hash of operation + target +
 * the asset/message identities (URL, SHA-256, status) it reports. The same
 * facts always yield the same ID; changed facts yield a different one.
 */
export function evidenceIdFor(operation, target, data = {}) {
  const items = [];
  const collect = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      items.push([item.url || item.path || item.id || '', item.sha256 || '', item.status || item.category || ''].join('|'));
    }
  };
  collect(data?.assets);
  collect(data?.discovered);
  collect(data?.messages);
  const basis = items.length
    ? { operation, target: String(target ?? ''), items: items.sort() }
    : { operation, target: String(target ?? ''), summary: JSON.stringify(data ?? {}) };
  return `ga-ev-${createHash('sha256').update(JSON.stringify(basis)).digest('hex').slice(0, 16)}`;
}

export function limitation(code, message, details = {}) {
  // Details describe the failure; they must not accidentally replace its
  // stable machine-readable code or message.
  return { ...details, code, message };
}

export function evidence(operation, target, data, extra = {}) {
  return {
    schema: 'grabberanything/evidence/v1',
    evidenceId: evidenceIdFor(operation, target, data),
    ok: true,
    operation,
    target,
    data,
    limitations: extra.limitations || [],
    warnings: extra.warnings || [],
    coverage: extra.coverage || null,
    stats: extra.stats || null,
    ...(extra.meta || {}),
  };
}

export function failure(operation, target, code, message, details = {}) {
  return {
    schema: 'grabberanything/evidence/v1',
    evidenceId: evidenceIdFor(operation, target, { error: { code, message } }),
    ok: false,
    operation,
    target,
    error: { code, message, ...details },
    limitations: [],
    warnings: [],
  };
}

/** Bounded total characters for compact tool replies. */
export function compactJson(value, maxChars = 60000) {
  const json = JSON.stringify(value, null, 2);
  if (json.length <= maxChars) return json;
  return JSON.stringify(
    {
      ...value,
      data: {
        ...(value.data || {}),
        truncated: true,
        note: `Output exceeded ${maxChars} characters; narrow the query with types/include/exclude or read the manifest on disk.`,
      },
    },
    null,
    2,
  );
}
