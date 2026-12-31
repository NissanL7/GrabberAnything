import test from 'node:test';
import assert from 'node:assert/strict';
import { makeGlb, parseGlb } from '../src/formats/glb.js';
import { convertObj } from '../src/formats/obj.js';
import { convertStl } from '../src/formats/stl.js';
import { convertPly } from '../src/formats/ply.js';
import { gltfToGlb } from '../src/formats/gltf.js';
import { sniff } from '../src/formats/detect.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9wAAAAABJRU5ErkJggg==', 'base64');

test('GLB round trip preserves JSON and BIN chunks', () => {
  const source = makeGlb({ asset: { version: '2.0' }, meshes: [{ primitives: [] }] }, Buffer.from([1, 2, 3, 4]));
  const parsed = parseGlb(source);
  assert.equal(parsed.version, 2);
  assert.equal(parsed.facts.meshes, 1);
  assert.deepEqual([...parsed.bin], [1, 2, 3, 4]);
  assert.throws(() => parseGlb(source.subarray(0, 10)), /cut off/);
});

test('OBJ conversion embeds MTL color and texture', async () => {
  const obj = Buffer.from('mtllib material.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nvt 0 0\nvt 1 0\nvt 0 1\nusemtl red\nf 1/1 2/2 3/3\n');
  const result = await convertObj(obj, 'https://models.test/a.obj', {
    loadText: async () => ({ text: 'newmtl red\nKd 1 0 0\nmap_Kd texture.png\n' }),
    loadBuffer: async () => ({ buffer: PNG, contentType: 'image/png' }),
  });
  const parsed = parseGlb(result.glb);
  assert.equal(parsed.facts.meshes, 1);
  assert.equal(parsed.facts.materials, 1);
  assert.equal(parsed.facts.embeddedImages, 1);
  assert.deepEqual(parsed.json.materials[0].pbrMetallicRoughness.baseColorFactor, [1, 0, 0, 1]);
});

test('ASCII and binary STL produce triangle meshes', () => {
  const ascii = Buffer.from('solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid x\n');
  assert.equal(parseGlb(convertStl(ascii).glb).facts.primitives, 1);
  const binary = Buffer.alloc(84 + 50);
  binary.writeUInt32LE(1, 80);
  binary.writeFloatLE(0, 84); binary.writeFloatLE(0, 88); binary.writeFloatLE(1, 92);
  const points = [0, 0, 0, 1, 0, 0, 0, 1, 0];
  points.forEach((value, index) => binary.writeFloatLE(value, 96 + index * 4));
  assert.equal(parseGlb(convertStl(binary).glb).facts.primitives, 1);
});

test('PLY ASCII polygon faces are triangulated', () => {
  const ply = Buffer.from('ply\nformat ascii 1.0\nelement vertex 4\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n1 1 0\n0 1 0\n4 0 1 2 3\n');
  const result = convertPly(ply);
  assert.equal(result.faceCount, 1);
  assert.equal(parseGlb(result.glb).json.accessors.find((a) => a.type === 'SCALAR').count, 6);
});

test('glTF external buffer and image are packed into one GLB', async () => {
  const json = {
    asset: { version: '2.0' },
    buffers: [{ uri: 'mesh.bin', byteLength: 4 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 4 }],
    images: [{ uri: 'texture.png' }],
  };
  const result = await gltfToGlb(Buffer.from(JSON.stringify(json)), 'https://models.test/a.gltf', {
    loadBuffer: async (url) => url.endsWith('.bin')
      ? { buffer: Buffer.from([1, 2, 3, 4]), contentType: 'application/octet-stream' }
      : { buffer: PNG, contentType: 'image/png' },
  });
  const parsed = parseGlb(result.glb);
  assert.equal(parsed.json.buffers.length, 1);
  assert.equal(parsed.json.buffers[0].uri, undefined);
  assert.equal(parsed.json.images[0].uri, undefined);
  assert.equal(parsed.facts.embeddedImages, 1);
  assert.equal(result.dependencies.length, 2);
});

test('content sniffing recognizes extensionless models and XML variants', () => {
  assert.equal(sniff(Buffer.from('v 0 0 0\nf 1 1 1\n'), 'https://x.test/download').format, 'obj');
  assert.equal(sniff(makeGlb({ asset: { version: '2.0' } }), 'https://x.test/download').format, 'glb');
  assert.equal(sniff(Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'), 'https://x.test/image').format, 'svg');
  assert.equal(sniff(Buffer.from('<?xml version="1.0"?><COLLADA xmlns="http://www.collada.org/2005/11/COLLADA"></COLLADA>'), 'https://x.test/model').format, 'dae');
  assert.equal(sniff(Buffer.from('newmtl red\nKd 1 0 0\n'), 'https://x.test/material.mtl').category, 'data');
});

test('self-contained data-URI glTF does not require a network loader', async () => {
  const json = { asset: { version: '2.0' }, buffers: [{ uri: 'data:application/octet-stream;base64,AAAAAA==', byteLength: 4 }] };
  const result = await gltfToGlb(Buffer.from(JSON.stringify(json)), 'https://x.test/a.gltf', {});
  assert.equal(parseGlb(result.glb).json.buffers[0].uri, undefined);
});
