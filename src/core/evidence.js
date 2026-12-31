/**
 * REA-inspired result envelope: every tool returns structured facts plus the
 * explicit limits of what was examined. An agent should never have to guess
 * whether a negative result means "not present" or "not inspected".
 */

export function limitation(code, message, details = {}) {
  // Details describe the failure; they must not accidentally replace its
  // stable machine-readable code or message.
  return { ...details, code, message };
}

export function evidence(operation, target, data, extra = {}) {
  return {
    schema: 'grabberanything/evidence/v1',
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
