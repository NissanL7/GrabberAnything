import { FormatError, makeGlb } from './glb.js';

const ATTRIBUTE_TYPES = {
  POSITION: { type: 'VEC3', components: 3 },
  NORMAL: { type: 'VEC3', components: 3 },
  TEXCOORD_0: { type: 'VEC2', components: 2 },
  TEXCOORD_1: { type: 'VEC2', components: 2 },
  COLOR_0: { type: 'VEC4', components: 4 },
  TANGENT: { type: 'VEC4', components: 4 },
};

function asFloatArray(value, components) {
  let values;
  if (value instanceof Float32Array) values = value;
  else if (Array.isArray(value) || ArrayBuffer.isView(value)) values = Float32Array.from(value);
  else throw new FormatError('invalid_mesh', `Expected a numeric ${components}-component attribute`);
  if (!values.length) throw new FormatError('invalid_mesh', `${components}-component attribute must not be empty`);
  for (const component of values) {
    if (!Number.isFinite(component)) throw new FormatError('invalid_mesh', 'Mesh attributes must contain only finite numbers');
  }
  return values;
}

function bounds(values, components) {
  const min = Array(components).fill(Infinity);
  const max = Array(components).fill(-Infinity);
  for (let i = 0; i < values.length; i += components) {
    for (let c = 0; c < components; c++) {
      const n = values[i + c];
      if (n < min[c]) min[c] = n;
      if (n > max[c]) max[c] = n;
    }
  }
  return { min, max };
}

/**
 * Build a valid glTF 2.0 binary from simple triangle primitives.
 * Each primitive has attributes (typed arrays or number arrays), optional
 * indices, and an optional material index. Images are embedded as bufferViews.
 */
export function buildMeshGlb({ name = 'GrabberAnything mesh', primitives, materials = [], images = [] }) {
  if (!Array.isArray(primitives) || primitives.length === 0) throw new FormatError('invalid_mesh', 'No triangle primitives to convert');
  if (!Array.isArray(materials) || !Array.isArray(images)) throw new FormatError('invalid_mesh', 'Mesh materials and images must be arrays');
  const chunks = [];
  const bufferViews = [];
  const accessors = [];
  const jsonPrimitives = [];
  let offset = 0;

  function align() {
    const padding = (4 - (offset % 4)) % 4;
    if (padding) {
      chunks.push(Buffer.alloc(padding));
      offset += padding;
    }
  }

  function addView(data, target) {
    align();
    let buffer;
    try {
      if (Buffer.isBuffer(data)) buffer = data;
      else if (data instanceof ArrayBuffer) buffer = Buffer.from(data);
      else if (ArrayBuffer.isView(data)) buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      else if (Array.isArray(data)) buffer = Buffer.from(data);
      else throw new Error('expected binary data');
    } catch (error) {
      throw new FormatError('invalid_mesh', `Invalid mesh buffer data: ${error.message}`);
    }
    const view = { buffer: 0, byteOffset: offset, byteLength: buffer.length };
    if (target) view.target = target;
    bufferViews.push(view);
    chunks.push(buffer);
    offset += buffer.length;
    return bufferViews.length - 1;
  }

  for (const primitive of primitives) {
    if (!primitive || typeof primitive !== 'object' || Array.isArray(primitive)) {
      throw new FormatError('invalid_mesh', 'Each primitive must be an object');
    }
    const attributes = {};
    for (const [semantic, raw] of Object.entries(primitive.attributes || {})) {
      const spec = ATTRIBUTE_TYPES[semantic];
      if (!spec) continue;
      const values = asFloatArray(raw, spec.components);
      if (values.length % spec.components !== 0) throw new FormatError('invalid_mesh', `${semantic} attribute length is not aligned`);
      const view = addView(values, 34962);
      const accessor = {
        bufferView: view,
        componentType: 5126,
        count: values.length / spec.components,
        type: spec.type,
      };
      if (semantic === 'POSITION') Object.assign(accessor, bounds(values, spec.components));
      attributes[semantic] = accessors.push(accessor) - 1;
    }
    if (attributes.POSITION == null) throw new FormatError('invalid_mesh', 'Every primitive needs POSITION data');
    const positionCount = accessors[attributes.POSITION].count;
    for (const [semantic, accessorIndex] of Object.entries(attributes)) {
      if (accessors[accessorIndex].count !== positionCount) {
        throw new FormatError('invalid_mesh', `${semantic} attribute count does not match POSITION`);
      }
    }
    let indices;
    if (primitive.indices && primitive.indices.length) {
      if (!Array.isArray(primitive.indices) && !ArrayBuffer.isView(primitive.indices)) {
        throw new FormatError('invalid_mesh', 'Triangle indices must be an array');
      }
      let max = 0;
      for (const index of primitive.indices) {
        if (!Number.isInteger(index) || index < 0 || index >= positionCount) {
          throw new FormatError('invalid_mesh', `Triangle index ${index} is outside the POSITION attribute`);
        }
        if (index > max) max = index;
      }
      const IndexArray = max <= 65535 ? Uint16Array : Uint32Array;
      indices = IndexArray.from(primitive.indices);
    } else {
      const IndexArray = positionCount <= 65536 ? Uint16Array : Uint32Array;
      indices = IndexArray.from({ length: positionCount }, (_, i) => i);
    }
    if (indices.length % 3 !== 0) throw new FormatError('invalid_mesh', 'Triangle index count must be divisible by three');
    const indexView = addView(indices, 34963);
    const indexAccessor = {
      bufferView: indexView,
      componentType: indices instanceof Uint16Array ? 5123 : 5125,
      count: indices.length,
      type: 'SCALAR',
    };
    const indexAccessorIndex = accessors.push(indexAccessor) - 1;
    const output = { attributes, indices: indexAccessorIndex, mode: 4 };
    if (primitive.material !== undefined) {
      if (!Number.isInteger(primitive.material) || primitive.material < 0) {
        throw new FormatError('invalid_mesh', 'Primitive material index must be a non-negative integer');
      }
      // trianglePrimitive uses material 0 as a convenient default even for
      // material-less STL/PLY meshes. Do not emit a dangling reference when
      // no materials array exists, but reject other explicit references.
      if (materials.length) {
        if (primitive.material >= materials.length) throw new FormatError('invalid_mesh', `Primitive material index ${primitive.material} is out of range`);
        output.material = primitive.material;
      } else if (primitive.material !== 0) {
        throw new FormatError('invalid_mesh', `Primitive material index ${primitive.material} has no materials array`);
      }
    }
    jsonPrimitives.push(output);
  }

  const jsonImages = [];
  const jsonTextures = [];
  for (let i = 0; i < images.length; i++) {
    const image = images[i];
    const view = addView(image.buffer, undefined);
    jsonImages.push({
      bufferView: view,
      mimeType: image.mimeType || 'image/png',
      ...(image.name ? { name: image.name } : {}),
    });
    jsonTextures.push({ source: i, sampler: 0 });
  }

  const jsonMaterials = materials.map((material) => {
    const copy = { ...material };
    const textureImage = copy.baseColorTextureImage;
    delete copy.baseColorTextureImage;
    if (Number.isInteger(textureImage) && jsonTextures[textureImage]) {
      copy.pbrMetallicRoughness = {
        ...(copy.pbrMetallicRoughness || {}),
        baseColorTexture: { index: textureImage },
      };
    }
    return copy;
  });

  const json = {
    asset: { version: '2.0', generator: 'GrabberAnything' },
    scene: 0,
    scenes: [{ name: 'GrabberAnything scene', nodes: [0] }],
    nodes: [{ name, mesh: 0 }],
    meshes: [{ name, primitives: jsonPrimitives }],
    buffers: [{ byteLength: offset }],
    bufferViews,
    accessors,
    ...(jsonMaterials.length ? { materials: jsonMaterials } : {}),
    ...(jsonImages.length ? {
      images: jsonImages,
      textures: jsonTextures,
      samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
    } : {}),
  };
  const bin = Buffer.concat(chunks, offset);
  return { glb: makeGlb(json, bin), json, bytes: bin.length };
}

export function triangleNormal(a, b, c) {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n = [
    ab[1] * ac[2] - ab[2] * ac[1],
    ab[2] * ac[0] - ab[0] * ac[2],
    ab[0] * ac[1] - ab[1] * ac[0],
  ];
  const length = Math.hypot(...n);
  return length > 1e-12 ? n.map((v) => v / length) : [0, 0, 1];
}

/** Convert an array of triangle corners into one indexed primitive. */
export function trianglePrimitive(corners, material = 0) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  const lookup = new Map();
  for (let base = 0; base < corners.length; base += 3) {
    const group = corners.slice(base, base + 3);
    const computedNormal = group.length === 3
      ? triangleNormal(group[0].p, group[1].p, group[2].p)
      : [0, 0, 1];
    for (const corner of group) {
      const p = corner.p;
      const n = corner.n || computedNormal;
      const uv = corner.uv || [0, 0];
      const key = `${p.join(',')}|${n.map((v) => v.toFixed(6)).join(',')}|${uv.join(',')}`;
      let index = lookup.get(key);
      if (index == null) {
        index = positions.length / 3;
        lookup.set(key, index);
        positions.push(...p);
        normals.push(...n);
        uvs.push(...uv);
      }
      indices.push(index);
    }
  }
  return {
    material,
    attributes: { POSITION: positions, NORMAL: normals, TEXCOORD_0: uvs },
    indices,
  };
}
