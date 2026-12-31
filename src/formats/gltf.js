import { makeGlb } from './glb.js';
import { sniff } from './detect.js';

function decodeDataUri(uri) {
  const match = /^data:([^;,]*)?((?:;[^,]*)?),(.*)$/s.exec(uri);
  if (!match) throw new Error('Invalid data URI');
  const mimeType = match[1] || 'text/plain';
  const metadata = match[2] || '';
  const payload = match[3];
  if (/(?:^|;)base64(?:;|$)/i.test(metadata)) return { buffer: Buffer.from(payload, 'base64'), mimeType };
  const bytes = [];
  for (let i = 0; i < payload.length; i++) {
    if (payload[i] === '%' && /^[0-9a-f]{2}$/i.test(payload.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(payload.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const encoded = Buffer.from(payload[i], 'utf8');
      bytes.push(...encoded);
    }
  }
  return { buffer: Buffer.from(bytes), mimeType };
}

function mimeForImage(response, uri) {
  if (response.mimeType) return response.mimeType;
  const contentType = String(response.contentType || '').split(';')[0].toLowerCase();
  if (contentType.startsWith('image/')) return contentType;
  const detected = sniff(response.buffer, uri, contentType);
  if (detected.format === 'jpg') return 'image/jpeg';
  if (['png', 'webp', 'avif', 'gif', 'bmp', 'tiff'].includes(detected.format)) return `image/${detected.format}`;
  return 'image/png';
}

function resolveUri(uri, baseUrl) {
  if (uri.startsWith('data:')) return uri;
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    throw new Error(`Cannot resolve glTF URI ${uri}`);
  }
}

/**
 * Pack a glTF JSON document and all of its buffer/image dependencies into one
 * self-contained GLB. BufferView offsets are rebased when buffers are joined.
 */
export async function gltfToGlb(buffer, sourceUrl, context = {}) {
  let json;
  try {
    json = JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`Invalid glTF JSON: ${error.message}`);
  }
  if (!json.asset || typeof json.asset.version !== 'string') throw new Error('glTF JSON has no asset.version');
  const requiresLoader = [...(json.buffers || []), ...(json.images || [])]
    .some((item) => typeof item.uri === 'string' && !item.uri.startsWith('data:'));
  if (requiresLoader && typeof context.loadBuffer !== 'function') {
    throw new Error('A buffer loader is required to pack external glTF dependencies');
  }
  const limitations = [];
  const warnings = [];
  const dependencies = [];
  const cache = new Map();
  const binParts = [];
  let binLength = 0;

  async function load(uri) {
    const resolved = resolveUri(uri, sourceUrl);
    if (cache.has(resolved)) return cache.get(resolved);
    let response;
    if (resolved.startsWith('data:')) {
      const decoded = decodeDataUri(resolved);
      response = { buffer: decoded.buffer, mimeType: decoded.mimeType, contentType: decoded.mimeType, url: resolved };
    } else {
      response = await context.loadBuffer(resolved);
      dependencies.push(resolved);
    }
    cache.set(resolved, response);
    return response;
  }

  function append(data) {
    const padding = (4 - (binLength % 4)) % 4;
    if (padding) {
      binParts.push(Buffer.alloc(padding));
      binLength += padding;
    }
    const start = binLength;
    binParts.push(data);
    binLength += data.length;
    return start;
  }

  const originalBuffers = Array.isArray(json.buffers) ? json.buffers : [];
  const bufferOffsets = [];
  for (let i = 0; i < originalBuffers.length; i++) {
    const original = originalBuffers[i];
    if (typeof original.uri !== 'string') {
      throw new Error(`glTF buffer ${i} has no URI; provide the external BIN data or use a GLB directly`);
    }
    let response;
    try {
      response = await load(original.uri);
    } catch (error) {
      throw new Error(`Could not load glTF buffer ${i} (${original.uri}): ${error.message}`);
    }
    if (Number.isFinite(original.byteLength) && original.byteLength !== response.buffer.length) {
      warnings.push({ code: 'buffer_length_mismatch', message: `Buffer ${i} declares ${original.byteLength} bytes but contains ${response.buffer.length}` });
    }
    bufferOffsets[i] = append(response.buffer);
  }

  // Rebase every existing view onto the single GLB BIN chunk.
  for (const view of json.bufferViews || []) {
    const oldBuffer = Number.isInteger(view.buffer) ? view.buffer : 0;
    if (!Number.isInteger(bufferOffsets[oldBuffer])) {
      throw new Error(`bufferView refers to missing buffer ${oldBuffer}`);
    }
    view.buffer = 0;
    view.byteOffset = (view.byteOffset || 0) + bufferOffsets[oldBuffer];
  }

  for (const image of json.images || []) {
    if (typeof image.uri !== 'string') continue;
    let response;
    try {
      response = await load(image.uri);
    } catch (error) {
      throw new Error(`Could not load glTF image (${image.uri}): ${error.message}`);
    }
    const byteOffset = append(response.buffer);
    const viewIndex = (json.bufferViews ||= []).push({
      buffer: 0,
      byteOffset,
      byteLength: response.buffer.length,
    }) - 1;
    image.bufferView = viewIndex;
    image.mimeType = mimeForImage(response, image.uri);
    delete image.uri;
  }

  if (binLength > 0 || originalBuffers.length > 0) {
    json.buffers = [{ byteLength: binLength }];
  } else {
    delete json.buffers;
  }
  if (!json.bufferViews?.length) delete json.bufferViews;
  json.asset = { ...json.asset, generator: json.asset.generator ? `${json.asset.generator}; packed by GrabberAnything` : 'GrabberAnything' };
  const bin = Buffer.concat(binParts, binLength);
  return {
    glb: makeGlb(json, bin),
    json,
    dependencies: [...new Set(dependencies)],
    limitations,
    warnings,
  };
}

export { decodeDataUri };
