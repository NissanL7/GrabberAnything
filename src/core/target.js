import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HttpClient } from './http.js';
import { normalizeOptions } from './options.js';
import { evidence } from './evidence.js';
import { inspectBuffer, convertModel, SUPPORTED_FORMATS } from '../formats/convert.js';
import { classifyUrl } from '../formats/detect.js';

function isHttp(value) {
  return /^https?:\/\//i.test(value);
}

export async function readTarget(target, input = {}) {
  const options = normalizeOptions(input);
  if (typeof target !== 'string' || !target.trim()) throw new Error('A URL or local file path is required');
  const value = target.trim();
  if (isHttp(value)) {
    const client = new HttpClient(options);
    const response = await client.getBuffer(value);
    return { buffer: response.buffer, sourceUrl: response.finalUrl || value, contentType: response.contentType, client, options };
  }
  const filePath = value.startsWith('file:') ? fileURLToPath(value) : path.resolve(value);
  const buffer = await readFile(filePath);
  if (buffer.length > options.maxBytes) throw new Error(`File exceeds maxBytes (${buffer.length} > ${options.maxBytes})`);
  return { buffer, sourceUrl: pathToFileURL(filePath).href, contentType: '', client: null, options, filePath };
}

export function targetLoaders(target, client) {
  async function load(url) {
    if (url.startsWith('file:')) {
      const buffer = await readFile(fileURLToPath(url));
      return { buffer, contentType: '', finalUrl: url, url };
    }
    if (!client) throw new Error(`Cannot load remote dependency ${url} without an HTTP client`);
    if (!await client.isAllowed(url)) throw new Error(`Dependency blocked by policy: ${url}`);
    return client.getBuffer(url);
  }
  return {
    loadBuffer: load,
    loadText: async (url) => {
      if (url.startsWith('file:')) {
        const response = await load(url);
        return { ...response, text: response.buffer.toString('utf8') };
      }
      if (!client) throw new Error(`Cannot load remote dependency ${url} without an HTTP client`);
      if (!await client.isAllowed(url)) throw new Error(`Dependency blocked by policy: ${url}`);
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
  if (inspection.error) result.ok = false;
  return result;
}

export async function convertTarget(target, output, input = {}) {
  const loaded = await readTarget(target, input);
  const detected = classifyUrl(loaded.sourceUrl);
  const loaders = targetLoaders(target, loaded.client);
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
    sourceFormat: converted.sourceFormat || detected.format,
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
    nativeGlb: SUPPORTED_FORMATS.nativeGlb,
    nativeConversion: SUPPORTED_FORMATS.nativeConversion,
    externalConversion: SUPPORTED_FORMATS.externalConversion,
    detectionOnly: SUPPORTED_FORMATS.detectionOnly,
    notes: [
      'GLB is validated and preserved.',
      'glTF, OBJ, STL, and PLY are converted locally to self-contained GLB where supported.',
      'FBX, DAE, USD, BLEND, and other formats require a local Assimp or Blender converter.',
      'Detection does not imply that a proprietary format can be decoded.',
    ],
  };
}
