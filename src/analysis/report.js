/**
 * Static artifact audit for a finished grab, in the spirit of rea's
 * evidence workflows: inventory first (manifest.json), then verify every
 * claimed file against what is actually on disk. Hash mismatches and
 * missing files are reported as integrity contradictions — never smoothed
 * over — and coverage distinguishes "downloaded and verified" from
 * "discovered but not selected" and from files that could not be checked.
 *
 * Design adapted from morluto/rea's evidence/artifact concepts (MIT; see
 * THIRD_PARTY_NOTICES.md). This implementation is original Node.js code
 * written for GrabberAnything's manifest format.
 */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { evidenceIdFor } from '../core/evidence.js';
import { resolveInside } from '../core/paths.js';

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_LISTED = 100;

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function resolveManifestPath(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw codedError('invalid_option', 'A grab output directory or manifest.json path is required');
  }
  const resolved = path.resolve(input.trim());
  const info = await stat(resolved).catch(() => null);
  if (!info) throw codedError('manifest_not_found', `No such file or directory: ${resolved}`);
  return info.isDirectory() ? path.join(resolved, 'manifest.json') : resolved;
}

function countBy(items, keyOf) {
  const counts = {};
  for (const item of items) {
    const key = keyOf(item) || 'unknown';
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

/**
 * Audit a grab output directory (or its manifest.json). Verifies SHA-256
 * hashes when the manifest records them, and reports missing files and
 * path escapes as integrity contradictions.
 */
export async function auditGrab(input, { verifyHashes = true } = {}) {
  const manifestPath = await resolveManifestPath(input);
  const info = await stat(manifestPath).catch(() => null);
  if (!info) throw codedError('manifest_not_found', `No manifest.json at ${manifestPath}`);
  if (info.size > MAX_MANIFEST_BYTES) {
    throw codedError('invalid_manifest', `Manifest exceeds ${MAX_MANIFEST_BYTES} bytes: ${manifestPath}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    throw codedError('invalid_manifest', `Could not parse ${manifestPath}: ${error.message}`);
  }
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.assets)) {
    throw codedError('invalid_manifest', `${manifestPath} is not a GrabberAnything manifest (missing assets array)`);
  }
  const root = path.dirname(manifestPath);
  const assets = manifest.assets;
  const discovered = Array.isArray(manifest.discovered) ? manifest.discovered : [];
  const selectedUrls = new Set(assets.map((a) => a.url).filter(Boolean));
  const notSelected = discovered.map((d) => d?.url).filter((u) => u && !selectedUrls.has(u));

  const verified = [];
  const unverified = [];
  const missing = [];
  const mismatched = [];
  const escapes = [];
  const limitations = [];

  for (const asset of assets) {
    if (!asset?.path || asset.status === 'planned') continue;
    let absolute;
    try {
      absolute = resolveInside(root, asset.path);
    } catch {
      escapes.push({ path: asset.path, url: asset.url || null });
      limitations.push({ code: 'path_escapes_output', message: `Manifest path escapes the output directory: ${asset.path}`, path: asset.path });
      continue;
    }
    let buffer;
    try {
      buffer = await readFile(absolute);
    } catch {
      missing.push({ path: asset.path, url: asset.url || null, status: asset.status || null });
      limitations.push({ code: 'missing_file', message: `Grabbed file named in manifest is missing: ${asset.path}`, path: asset.path, url: asset.url || null });
      continue;
    }
    if (verifyHashes && asset.sha256) {
      const actual = createHash('sha256').update(buffer).digest('hex');
      if (actual === asset.sha256) {
        verified.push(asset.path);
      } else {
        mismatched.push({ path: asset.path, url: asset.url || null, expected: asset.sha256, actual });
        limitations.push({ code: 'hash_mismatch', message: `SHA-256 mismatch for ${asset.path}`, path: asset.path, expected: asset.sha256, actual });
      }
    } else {
      unverified.push(asset.path);
    }
  }

  const limitationCounts = countBy(manifest.limitations || [], (item) => item?.code);
  const grabOk = manifest.ok !== false;
  const ok = grabOk && mismatched.length === 0 && missing.length === 0 && escapes.length === 0;
  const unknowns = [
    `${notSelected.length} discovered asset(s) were not selected for download; their absence from assets[] is not evidence they do not exist.`,
    ...(verifyHashes ? [] : ['Hash verification was disabled for this audit; file contents were not checked against the manifest.']),
    ...(unverified.length ? [`${unverified.length} present file(s) have no SHA-256 in the manifest and could not be hash-verified.`] : []),
  ];

  return {
    ok,
    manifestPath,
    manifestSchema: manifest.schema || null,
    manifestEvidenceId: manifest.evidenceId || evidenceIdFor('grab_assets', manifest.targetUrl || null, { assets, discovered }),
    targetUrl: manifest.targetUrl || null,
    generatedAt: manifest.generatedAt || null,
    grabOk,
    provenance: manifest.provenance || null,
    counts: {
      byStatus: countBy(assets, (a) => a?.status),
      byCategory: countBy(assets, (a) => a?.category),
      byFormat: countBy(assets, (a) => a?.sourceFormat || a?.outputFormat || a?.format),
    },
    limitationsGrouped: Object.entries(limitationCounts).map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count),
    integrity: {
      verified: verified.length,
      verifiedPaths: verified.slice(0, MAX_LISTED),
      unverified: unverified.length,
      missing: missing.slice(0, MAX_LISTED),
      missingCount: missing.length,
      mismatched: mismatched.slice(0, MAX_LISTED),
      mismatchedCount: mismatched.length,
      pathEscapes: escapes.slice(0, MAX_LISTED),
      pathEscapesCount: escapes.length,
    },
    notSelected: { count: notSelected.length, urls: notSelected.slice(0, MAX_LISTED) },
    limitations,
    unknowns,
    coverage: {
      discovered: discovered.length,
      selected: assets.length,
      verified: verified.length,
      unverified: unverified.length,
      missing: missing.length,
      mismatched: mismatched.length,
      notSelected: notSelected.length,
      sourceComplete: true,
    },
  };
}
