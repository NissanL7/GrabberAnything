import { readFile, mkdir, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HttpClient } from './http.js';
import { normalizeOptions } from './options.js';
import { evidence } from './evidence.js';
import { inspectBuffer, convertModel, SUPPORTED_FORMATS } from '../formats/convert.js';
import { classifyUrl } from '../formats/detect.js';
import { isHttpUrl } from '../utils/url.js';
import { CATEGORIES } from './paths.js';

function isHttp(value) {
  return typeof value === 'string' && isHttpUrl(value);
}

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export async function readTarget(target, input = {}) {
  const options = normalizeOptions(input);
  if (typeof target !== 'string' || !target.trim()) throw new Error('A URL or local file path is required');
  const value = target.trim();
  if (isHttp(value)) {
    options.rootOrigin = new URL(value).origin;
    const client = new HttpClient(options);
    if (!await client.isAllowed(value)) throw codedError('blocked_by_policy', `Target blocked by policy: ${value}`);
    const response = await client.getBuffer(value);
    return { buffer: response.buffer, sourceUrl: response.finalUrl || value, contentType: response.contentType, client, options };
  }
  const filePath = /^file:/i.test(value) ? fileURLToPath(value) : path.resolve(value);
  const info = await stat(filePath);
  if (info.size > options.maxBytes) throw codedError('too_large', `File exceeds maxBytes (${info.size} > ${options.maxBytes})`);
  const buffer = await readFile(filePath);
  if (buffer.length > options.maxBytes) throw codedError('too_large', `File exceeds maxBytes (${buffer.length} > ${options.maxBytes})`);
  return { buffer, sourceUrl: pathToFileURL(filePath).href, contentType: '', client: null, options, filePath };
}

export function targetLoaders(target, client, options = {}) {
  // A remote document must never be able to turn a relative/file URI into a
  // local filesystem read. Local conversion may intentionally use local
  // dependencies; remote dependencies still require an HTTP client.
  const localTarget = typeof target === 'string' && (!isHttp(target) || /^file:/i.test(target));

  function checkRemote(url, method = 'getBuffer') {
    if (!isHttpUrl(url)) throw codedError('dependency_scheme_blocked', `Dependency must use HTTP(S): ${url}`);
    if (!client || typeof client.isAllowed !== 'function' || typeof client[method] !== 'function') {
      throw codedError('remote_dependency_unavailable', `Cannot load remote dependency ${url} without an HTTP client`);
    }
  }

  async function load(url) {
    let parsed;
    try { parsed = new URL(url); }
    catch { throw codedError('dependency_scheme_blocked', `Invalid dependency URL: ${url}`); }
    if (parsed.protocol === 'file:') {
      if (!localTarget) throw codedError('dependency_scheme_blocked', `Remote model cannot load local file dependency: ${url}`);
      const filePath = fileURLToPath(url);
      const info = await stat(filePath);
      if (info.size > options.maxBytes) throw codedError('too_large', `Dependency exceeds maxBytes (${info.size} > ${options.maxBytes})`);
      const buffer = await readFile(filePath);
      if (buffer.length > options.maxBytes) throw codedError('too_large', `Dependency exceeds maxBytes (${buffer.length} > ${options.maxBytes})`);
      return { buffer, contentType: '', finalUrl: url, url };
    }
    checkRemote(url);
    if (options.sameDomain && options.rootOrigin && parsed.origin !== options.rootOrigin) {
      throw codedError('dependency_blocked', `Dependency blocked by sameDomain policy: ${url}`);
    }
    if (!await client.isAllowed(url)) throw codedError('dependency_blocked', `Dependency blocked by policy: ${url}`);
    return client.getBuffer(url);
  }
  return {
    loadBuffer: load,
    loadText: async (url) => {
      let parsed;
      try { parsed = new URL(url); }
      catch { throw codedError('dependency_scheme_blocked', `Invalid dependency URL: ${url}`); }
      if (parsed.protocol === 'file:') {
        const response = await load(url);
        return { ...response, text: response.buffer.toString('utf8') };
      }
      checkRemote(url, 'getText');
      if (options.sameDomain && options.rootOrigin && parsed.origin !== options.rootOrigin) {
        throw codedError('dependency_blocked', `Dependency blocked by sameDomain policy: ${url}`);
      }
      if (!await client.isAllowed(url)) throw codedError('dependency_blocked', `Dependency blocked by policy: ${url}`);
      return client.getText(url);
    },
  };
}

export async function inspectTarget(target, input = {}) {
  const loaded = await readTarget(target, input);
  const inspection = await inspectBuffer(loaded.buffer, loaded.sourceUrl, { contentType: loaded.contentType });
  const result = evidence('inspect_model', target, { ...inspection, sourceUrl: loaded.sourceUrl }, {
    limitations: inspection.error ? [{ code: inspection.error.code, message: inspection.error.message }] : [],
  });
  if (inspection.error) {
    result.ok = false;
    result.error = inspection.error;
  }
  return result;
}

export async function convertTarget(target, output, input = {}) {
  const loaded = await readTarget(target, input);
  const detected = classifyUrl(loaded.sourceUrl);
  const loaders = targetLoaders(target, loaded.client, loaded.options);
  const converted = await convertModel(loaded.buffer, loaded.sourceUrl, {
    ...loaded.options,
    format: detected.format === 'unknown' ? undefined : detected.format,
    contentType: loaded.contentType,
    ...loaders,
  });
  const destination = path.resolve(output || `${loaded.filePath ? path.basename(loaded.filePath).replace(/\.[^.]+$/, '') : 'model'}.glb`);
  if (!destination.toLowerCase().endsWith('.glb')) throw new Error('Conversion output must end in .glb');
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, converted.glb);
  return evidence('convert_model', target, {
    outputPath: destination,
    bytes: converted.glb.length,
    sourceFormat: converted.sourceFormat || (converted.alreadyGlb ? 'glb' : detected.format),
    outputFormat: 'glb',
    alreadyGlb: converted.alreadyGlb === true,
    facts: converted.facts || null,
    dependencies: converted.dependencies || [],
    limitations: converted.limitations || [],
    warnings: converted.warnings || [],
  }, { limitations: converted.limitations || [], warnings: converted.warnings || [] });
}

export function formatCatalog() {
  return {
    schema: 'grabberanything/formats/v1',
    assetCategories: [...CATEGORIES],
    nativeGlb: SUPPORTED_FORMATS.nativeGlb,
    nativeConversion: SUPPORTED_FORMATS.nativeConversion,
    externalConversion: SUPPORTED_FORMATS.externalConversion,
    detectionOnly: SUPPORTED_FORMATS.detectionOnly,
    notes: [
      'GLB is validated and preserved.',
      'glTF, OBJ, STL, and PLY are converted locally to self-contained GLB where supported.',
      'FBX, DAE, USD, BLEND, and other formats require a local Assimp or Blender converter.',
      'Detection does not imply that a proprietary format can be decoded.',
      '.binz/OSGJS is detection-only: archive the opaque bytes if authorized, but do not expect GLB conversion.',
      'Email messages (.eml/.mbox/.msg/.emlx) are archived as the `email` asset category and are never converted to GLB; extensionless inbox API responses are sniffed, so an .eml payload served without a suffix still lands under email/.',
      'Remote glTF dependencies cannot use file: URLs; local conversion may use local dependencies.',
    ],
  };
}
