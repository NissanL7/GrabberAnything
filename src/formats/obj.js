import { buildMeshGlb, trianglePrimitive } from './mesh.js';
import { sniff } from './detect.js';
import { FormatError, toBuffer } from './glb.js';

function resolveIndex(raw, length) {
  if (raw == null || !/^[+-]?\d+$/.test(String(raw))) return -1;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value === 0) return -1;
  const index = value > 0 ? value - 1 : length + value;
  return index >= 0 && index < length ? index : -1;
}

function parseFaceToken(token, positions, normals, uvs) {
  const parts = token.split('/');
  if (parts.length > 3) return null;
  const p = resolveIndex(parts[0], positions.length);
  if (p < 0) return null;
  const t = parts[1] ? resolveIndex(parts[1], uvs.length) : -1;
  const n = parts[2] ? resolveIndex(parts[2], normals.length) : -1;
  return {
    p: positions[p],
    uv: t >= 0 ? uvs[t] : null,
    n: n >= 0 ? normals[n] : null,
  };
}

export function parseObj(text) {
  if (typeof text !== 'string') throw new FormatError('invalid_obj', 'OBJ input must be text');
  const positions = [];
  const normals = [];
  const uvs = [];
  const faces = [];
  const mtllibs = [];
  let material = 'default';
  let name = 'OBJ mesh';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const keyword = parts.shift();
    if (keyword === 'v' || keyword === 'vn') {
      if (parts.length < 3) throw new FormatError('invalid_obj', `OBJ ${keyword} requires three coordinates`);
      const values = parts.slice(0, 3).map(Number);
      if (!values.every(Number.isFinite)) throw new FormatError('invalid_obj', `OBJ ${keyword} contains non-finite coordinates`);
      (keyword === 'v' ? positions : normals).push(values);
    } else if (keyword === 'vt') {
      if (!parts.length) throw new FormatError('invalid_obj', 'OBJ vt requires a coordinate');
      const values = [Number(parts[0]), parts.length > 1 ? Number(parts[1]) : 0];
      if (!values.every(Number.isFinite)) throw new FormatError('invalid_obj', 'OBJ vt contains non-finite coordinates');
      uvs.push(values);
    } else if (keyword === 'f') {
      if (parts.length < 3) throw new FormatError('invalid_obj', 'OBJ face requires at least three corners');
      const corners = parts.map((token) => parseFaceToken(token, positions, normals, uvs));
      if (corners.some((corner) => !corner)) throw new FormatError('invalid_obj', 'OBJ face contains an invalid vertex reference');
      faces.push({ material, corners });
    } else if ((keyword === 'usemtl' || keyword === 'newmtl') && parts.length) {
      if (keyword === 'usemtl') material = parts.join(' ');
    } else if (keyword === 'mtllib' && parts.length) {
      mtllibs.push(parts.join(' '));
    } else if ((keyword === 'o' || keyword === 'g') && parts.length && name === 'OBJ mesh') {
      name = parts.join(' ');
    }
  }
  return { positions, normals, uvs, faces, mtllibs, name };
}

export function parseMtl(text) {
  if (typeof text !== 'string') throw new FormatError('invalid_mtl', 'MTL input must be text');
  const materials = new Map();
  let current = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const keyword = parts.shift();
    if (keyword === 'newmtl') {
      const name = parts.join(' ');
      current = { name, baseColorFactor: [0.8, 0.8, 0.8, 1], roughnessFactor: 0.8, mapPath: null };
      materials.set(name, current);
    } else if (!current) {
      continue;
    } else if (keyword === 'Kd') {
      if (parts.length < 3) throw new FormatError('invalid_mtl', 'MTL Kd requires three color components');
      const values = parts.slice(0, 3).map(Number);
      if (!values.every(Number.isFinite)) throw new FormatError('invalid_mtl', 'MTL Kd contains non-finite color components');
      current.baseColorFactor = [...values, current.baseColorFactor[3]];
    } else if (keyword === 'Ns') {
      if (!parts.length) throw new FormatError('invalid_mtl', 'MTL Ns requires a value');
      const shininess = Number(parts[0]);
      if (!Number.isFinite(shininess)) throw new FormatError('invalid_mtl', 'MTL Ns contains a non-finite value');
      current.roughnessFactor = Math.max(0.05, Math.min(1, 1 - shininess / 1000));
    } else if (keyword === 'd' || keyword === 'Tr') {
      if (!parts.length) throw new FormatError('invalid_mtl', `MTL ${keyword} requires a value`);
      const value = Number(parts[0]);
      if (!Number.isFinite(value)) throw new FormatError('invalid_mtl', `MTL ${keyword} contains a non-finite value`);
      current.baseColorFactor[3] = keyword === 'Tr' ? 1 - value : value;
    } else if (keyword === 'map_Kd' && parts.length) {
      // Texture options precede the filename; the final token is the path.
      current.mapPath = parts[parts.length - 1];
    }
  }
  return materials;
}

function resolve(raw, base) {
  try {
    return new URL(raw, base).href;
  } catch {
    return null;
  }
}

function imageMime(response, url) {
  const detected = sniff(response.buffer, url, response.contentType || '');
  if (['png', 'jpg', 'webp', 'avif', 'gif', 'bmp', 'tiff'].includes(detected.format)) {
    return detected.format === 'jpg' ? 'image/jpeg' : `image/${detected.format}`;
  }
  const mime = String(response.contentType || '').split(';')[0].toLowerCase();
  return mime.startsWith('image/') ? mime : 'image/png';
}

/** Convert Wavefront OBJ, including MTL colors and embedded base-color textures. */
export async function convertObj(buffer, sourceUrl, context = {}) {
  buffer = toBuffer(buffer, 'OBJ');
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const parsed = parseObj(text);
  if (!parsed.faces.length) throw new FormatError('invalid_obj', 'OBJ contains no valid faces');
  const limitations = [];
  const materialDefinitions = new Map();
  const textureCache = new Map();

  async function loadMaterial(lib) {
    const url = resolve(lib, sourceUrl);
    if (!url || !context.loadText) {
      limitations.push({ code: 'material_not_loaded', message: `Could not resolve MTL library ${lib}` });
      return;
    }
    try {
      const response = await context.loadText(url);
      for (const [name, definition] of parseMtl(response.text)) {
        definition.mtlUrl = url;
        materialDefinitions.set(name, definition);
      }
    } catch (error) {
      limitations.push({ code: 'material_load_failed', message: `Could not load MTL ${url}: ${error.message}` });
    }
  }
  for (const lib of parsed.mtllibs) await loadMaterial(lib);

  const usedNames = [...new Set(parsed.faces.map((face) => face.material))];
  for (const name of usedNames) {
    if (!materialDefinitions.has(name)) {
      materialDefinitions.set(name, { name, baseColorFactor: [0.8, 0.8, 0.8, 1], roughnessFactor: 0.8, mapPath: null });
    }
  }
  // Only emit materials actually used by faces; unused MTL entries and their
  // textures should not cause extra network requests or limitations.
  const materialNames = usedNames;
  const materialIndex = new Map(materialNames.map((name, index) => [name, index]));
  const materials = [];
  const images = [];

  for (const name of materialNames) {
    const definition = materialDefinitions.get(name);
    const material = {
      name,
      pbrMetallicRoughness: {
        baseColorFactor: definition.baseColorFactor || [0.8, 0.8, 0.8, 1],
        metallicFactor: 0,
        roughnessFactor: definition.roughnessFactor ?? 0.8,
      },
      doubleSided: true,
    };
    if (definition.mapPath && context.loadBuffer) {
      const textureUrl = resolve(definition.mapPath, definition.mtlUrl || sourceUrl);
      if (textureUrl) {
        try {
          if (!textureCache.has(textureUrl)) textureCache.set(textureUrl, await context.loadBuffer(textureUrl));
          const response = await textureCache.get(textureUrl);
          const imageIndex = images.length;
          images.push({ buffer: response.buffer, mimeType: imageMime(response, textureUrl), name: definition.mapPath });
          material.baseColorTextureImage = imageIndex;
        } catch (error) {
          limitations.push({ code: 'texture_load_failed', message: `Could not embed texture ${textureUrl}: ${error.message}` });
        }
      }
    } else if (definition.mapPath) {
      limitations.push({ code: 'texture_not_loaded', message: `Texture loader is unavailable for ${definition.mapPath}` });
    }
    materials.push(material);
  }

  const corners = [];
  const faceMaterials = [];
  for (const face of parsed.faces) {
    for (let i = 1; i < face.corners.length - 1; i++) {
      corners.push(face.corners[0], face.corners[i], face.corners[i + 1]);
      faceMaterials.push(materialIndex.get(face.material) ?? 0);
    }
  }
  // Build one primitive per material while retaining the original triangulation.
  const primitives = [];
  for (let materialIndexValue = 0; materialIndexValue < materials.length; materialIndexValue++) {
    const materialCorners = [];
    let cursor = 0;
    for (let i = 0; i < parsed.faces.length; i++) {
      const face = parsed.faces[i];
      const triangles = face.corners.length - 2;
      if (faceMaterials[cursor] === materialIndexValue) materialCorners.push(...corners.slice(cursor * 3, (cursor + triangles) * 3));
      cursor += triangles;
    }
    if (materialCorners.length) primitives.push(trianglePrimitive(materialCorners, materialIndexValue));
  }
  const result = buildMeshGlb({ name: parsed.name, primitives, materials, images });
  return { ...result, limitations, dependencies: [...textureCache.keys()] };
}
