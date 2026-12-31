const GLB_MAGIC = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;

export class FormatError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'FormatError';
    this.code = code;
    this.details = details;
  }
}

export function toBuffer(value, label = 'input') {
  if (Buffer.isBuffer(value)) return value;
  try {
    return Buffer.from(value);
  } catch (error) {
    throw new FormatError('invalid_buffer', `${label} must be a Buffer, ArrayBuffer, typed array, or string`, { cause: error.message });
  }
}

const OBJECT_ARRAY_FIELDS = [
  'buffers', 'bufferViews', 'accessors', 'meshes', 'nodes', 'scenes', 'skins',
  'animations', 'materials', 'textures', 'images', 'samplers', 'cameras',
];
const STRING_ARRAY_FIELDS = ['extensionsUsed', 'extensionsRequired'];

/** Validate the structural invariants used by inspection and packing. */
export function validateGltfJson(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new FormatError('invalid_gltf_json', 'glTF JSON root must be an object');
  }
  if (!json.asset || typeof json.asset !== 'object' || Array.isArray(json.asset) || typeof json.asset.version !== 'string') {
    throw new FormatError('invalid_gltf_asset', 'glTF JSON has no asset.version');
  }
  for (const field of [...OBJECT_ARRAY_FIELDS, ...STRING_ARRAY_FIELDS]) {
    const value = json[field];
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      throw new FormatError('invalid_gltf_structure', `glTF ${field} must be an array`, { field });
    }
    if (OBJECT_ARRAY_FIELDS.includes(field)) {
      for (const item of value) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw new FormatError('invalid_gltf_structure', `glTF ${field} entries must be objects`, { field });
        }
      }
    } else if (value.some((item) => typeof item !== 'string')) {
      throw new FormatError('invalid_gltf_structure', `glTF ${field} entries must be strings`, { field });
    }
  }
  for (const [index, mesh] of (json.meshes || []).entries()) {
    if (mesh.primitives !== undefined && !Array.isArray(mesh.primitives)) {
      throw new FormatError('invalid_gltf_structure', `glTF mesh ${index} primitives must be an array`, { field: 'meshes', index });
    }
  }
  return json;
}

export function parseGlb(buffer) {
  buffer = toBuffer(buffer, 'GLB');
  if (buffer.length < 12) throw new FormatError('truncated_glb', 'GLB header is cut off', { availableBytes: buffer.length, requiredBytes: 12 });
  if (buffer.readUInt32LE(0) !== GLB_MAGIC) throw new FormatError('bad_glb_magic', 'Missing glTF binary magic');
  const version = buffer.readUInt32LE(4);
  const declaredLength = buffer.readUInt32LE(8);
  if (version !== 2) throw new FormatError('unsupported_glb_version', `Unsupported GLB version ${version}`, { version });
  if (declaredLength !== buffer.length) {
    throw new FormatError('glb_length_mismatch', `GLB declared length ${declaredLength} does not match file length ${buffer.length}`, { declaredLength, actualLength: buffer.length });
  }
  const chunks = [];
  let offset = 12;
  let json;
  let bin = null;
  while (offset < buffer.length) {
    if (offset + 8 > buffer.length) throw new FormatError('truncated_chunk_header', 'GLB chunk header is cut off', { offset });
    const length = buffer.readUInt32LE(offset);
    const type = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + length;
    if (end > buffer.length) throw new FormatError('truncated_chunk', 'GLB chunk crosses the declared file length', { offset, length, availableBytes: buffer.length - start });
    if (length % 4 !== 0) throw new FormatError('unaligned_chunk', 'GLB chunk length is not 4-byte aligned', { offset, length });
    const data = buffer.subarray(start, end);
    const chunk = { type: type === JSON_CHUNK ? 'JSON' : type === BIN_CHUNK ? 'BIN' : `0x${type.toString(16).padStart(8, '0')}`, offset: start, length };
    if (type === JSON_CHUNK) {
      if (chunks.length !== 0) throw new FormatError('json_chunk_not_first', 'The first GLB chunk must be JSON', { offset });
      try {
        json = JSON.parse(data.toString('utf8').replace(/\0+$/g, '').trim());
      } catch (error) {
        throw new FormatError('invalid_glb_json', `Invalid GLB JSON chunk: ${error.message}`, { offset: start });
      }
      chunk.json = json;
    } else if (type === BIN_CHUNK) {
      if (bin) throw new FormatError('multiple_bin_chunks', 'GLB contains more than one BIN chunk', { offset: start });
      bin = data;
    }
    chunks.push(chunk);
    offset = end;
  }
  if (json === undefined) throw new FormatError('missing_json_chunk', 'GLB has no JSON chunk');
  validateGltfJson(json);
  const meshCount = json.meshes?.length || 0;
  const primitiveCount = (json.meshes || []).reduce((n, mesh) => n + (Array.isArray(mesh.primitives) ? mesh.primitives.length : 0), 0);
  const imageCount = json.images?.length || 0;
  const embeddedImages = (json.images || []).filter((image) => Number.isInteger(image.bufferView)).length;
  return {
    format: 'glb',
    version,
    declaredLength,
    actualLength: buffer.length,
    chunks: chunks.map(({ json: _json, ...chunk }) => chunk),
    json,
    bin,
    facts: {
      generator: json.asset.generator || null,
      glTFVersion: json.asset.version,
      scenes: json.scenes?.length || 0,
      nodes: json.nodes?.length || 0,
      meshes: meshCount,
      primitives: primitiveCount,
      materials: json.materials?.length || 0,
      textures: json.textures?.length || 0,
      images: imageCount,
      embeddedImages,
      externalImages: (json.images || []).filter((image) => typeof image.uri === 'string').length,
      animations: json.animations?.length || 0,
      skins: json.skins?.length || 0,
      extensionsUsed: json.extensionsUsed || [],
      extensionsRequired: json.extensionsRequired || [],
    },
  };
}

export function makeGlb(json, bin = Buffer.alloc(0)) {
  const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonPadding = (4 - (jsonBuffer.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonBuffer, Buffer.alloc(jsonPadding, 0x20)]);
  const binPadding = (4 - (bin.length % 4)) % 4;
  const binChunk = bin.length ? Buffer.concat([bin, Buffer.alloc(binPadding)]) : null;
  const chunks = [jsonChunk];
  if (binChunk) chunks.push(binChunk);
  const bodyLength = chunks.reduce((n, chunk) => n + 8 + chunk.length, 0);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(GLB_MAGIC, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + bodyLength, 8);
  const parts = [header];
  for (let i = 0; i < chunks.length; i++) {
    const chunkHeader = Buffer.alloc(8);
    chunkHeader.writeUInt32LE(chunks[i].length, 0);
    chunkHeader.writeUInt32LE(i === 0 ? JSON_CHUNK : BIN_CHUNK, 4);
    parts.push(chunkHeader, chunks[i]);
  }
  return Buffer.concat(parts);
}

export function inspectGlb(buffer) {
  const parsed = parseGlb(buffer);
  return {
    format: 'glb',
    version: parsed.version,
    length: parsed.actualLength,
    chunks: parsed.chunks,
    facts: parsed.facts,
  };
}
