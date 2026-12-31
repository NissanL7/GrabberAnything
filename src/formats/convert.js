import { parseGlb, inspectGlb, FormatError } from './glb.js';
import { sniff, isModelFormat } from './detect.js';
import { gltfToGlb } from './gltf.js';
import { convertObj, parseObj } from './obj.js';
import { convertStl, parseStl } from './stl.js';
import { convertPly, parsePly } from './ply.js';
import { convertExternal } from './external.js';

export async function convertModel(buffer, sourceUrl, options = {}) {
  const detected = sniff(buffer, sourceUrl, options.contentType || '');
  const format = options.format || detected.format;
  if (format === 'glb') {
    const inspected = inspectGlb(buffer);
    return { glb: buffer, format: 'glb', alreadyGlb: true, facts: inspected.facts, limitations: [], warnings: [] };
  }
  if (format === 'gltf' || format === 'vrm' && buffer.toString('utf8', 0, 20).trimStart().startsWith('{')) {
    const result = await gltfToGlb(buffer, sourceUrl, options);
    return { ...result, format: 'glb', sourceFormat: format, alreadyGlb: false };
  }
  if (format === 'obj') {
    const result = await convertObj(buffer, sourceUrl, options);
    return { ...result, format: 'glb', sourceFormat: 'obj', alreadyGlb: false };
  }
  if (format === 'stl') {
    const result = convertStl(buffer);
    return { ...result, format: 'glb', sourceFormat: 'stl', alreadyGlb: false };
  }
  if (format === 'ply') {
    const result = convertPly(buffer);
    return { ...result, format: 'glb', sourceFormat: 'ply', alreadyGlb: false };
  }
  if (isModelFormat(format)) {
    const glb = await convertExternal(format, buffer, options);
    return { glb, format: 'glb', sourceFormat: format, alreadyGlb: false, limitations: [], warnings: [] };
  }
  throw new FormatError('not_a_model', `Detected ${format || 'unknown'} rather than a supported 3D model`, { detected });
}

export async function inspectBuffer(buffer, sourceUrl = '', options = {}) {
  const detected = sniff(buffer, sourceUrl, options.contentType || '');
  const format = detected.format;
  const base = { format, category: detected.category, confidence: detected.confidence, bytes: buffer.length };
  try {
    if (format === 'glb') return { ...base, ...inspectGlb(buffer) };
    if (format === 'gltf') {
      const json = JSON.parse(buffer.toString('utf8'));
      return {
        ...base,
        facts: {
          glTFVersion: json.asset?.version,
          generator: json.asset?.generator || null,
          buffers: json.buffers?.length || 0,
          bufferViews: json.bufferViews?.length || 0,
          meshes: json.meshes?.length || 0,
          materials: json.materials?.length || 0,
          images: json.images?.length || 0,
          externalBuffers: (json.buffers || []).filter((item) => typeof item.uri === 'string' && !item.uri.startsWith('data:')).length,
          externalImages: (json.images || []).filter((item) => typeof item.uri === 'string' && !item.uri.startsWith('data:')).length,
        },
      };
    }
    if (format === 'obj') {
      const parsed = parseObj(buffer.toString('utf8'));
      return { ...base, facts: { vertices: parsed.positions.length, normals: parsed.normals.length, textureCoordinates: parsed.uvs.length, faces: parsed.faces.length, materials: [...new Set(parsed.faces.map((face) => face.material))] } };
    }
    if (format === 'stl') {
      const parsed = parseStl(buffer);
      return { ...base, facts: { encoding: parsed.format, triangles: parsed.triangles.length } };
    }
    if (format === 'ply') {
      const parsed = parsePly(buffer);
      return { ...base, facts: { encoding: parsed.header.format, vertices: parsed.vertices.length, faces: parsed.faces.length } };
    }
    return base;
  } catch (error) {
    return { ...base, error: { code: error.code || 'inspection_failed', message: error.message } };
  }
}

export const SUPPORTED_FORMATS = Object.freeze({
  nativeGlb: ['glb'],
  nativeConversion: ['gltf', 'obj', 'stl', 'ply'],
  externalConversion: ['fbx', 'dae', '3ds', 'blend', 'usd', 'usda', 'usdc', 'usdz', 'x', 'md5mesh', 'md5anim', 'skp', 'ifc', 'step', 'iges', 'brep'],
  detectionOnly: ['mtl'],
});
