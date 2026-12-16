// Builds the small built-in kit of the plant world (D8): nine low-poly machine models as GLB files in web/public/kit. Each model is one mesh with vertex colours
// and one material, so it draws in one call, and it fits a unit box (x and z from -0.5 to 0.5, y from 0 to 1) that the scene scales to the machine's size.
// Run `node scripts/build-kit.mjs` to rebuild; the files are committed so nobody needs to.
import { mkdirSync, writeFileSync } from "node:fs";

const STEEL = [0.55, 0.6, 0.66];
const BODY = [0.3, 0.45, 0.62];
const DARK = [0.16, 0.18, 0.22];
const ORANGE = [0.93, 0.55, 0.16];
const WHITE = [0.9, 0.92, 0.94];
const GREEN = [0.25, 0.62, 0.4];
const WOOD = [0.7, 0.55, 0.36];
const RED = [0.78, 0.25, 0.22];

// A part is a list of triangles with flat normals and one colour.
const box = (cx, cy, cz, w, h, d, color) => {
  const x0 = cx - w / 2, x1 = cx + w / 2, y0 = cy - h / 2, y1 = cy + h / 2, z0 = cz - d / 2, z1 = cz + d / 2;
  const faces = [
    [[0, 0, 1], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]],
    [[0, 0, -1], [x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0]],
    [[1, 0, 0], [x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1]],
    [[-1, 0, 0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]],
    [[0, 1, 0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0]],
    [[0, -1, 0], [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]],
  ];
  return faces.map(([n, a, b, c, d2]) => ({ n, quad: [a, b, c, d2], color }));
};
// A prism with `sides` sides, axis along "y" or "x" or "z".
const cyl = (cx, cy, cz, r, len, axis, color, sides = 10) => {
  const out = [];
  const at = (angle, t) => {
    const a = Math.cos(angle) * r, b = Math.sin(angle) * r;
    if (axis === "y") return [cx + a, cy + t, cz + b];
    if (axis === "x") return [cx + t, cy + a, cz + b];
    return [cx + a, cy + b, cz + t];
  };
  const dir = (angle) => {
    const a = Math.cos(angle), b = Math.sin(angle);
    return axis === "y" ? [a, 0, b] : axis === "x" ? [0, a, b] : [a, b, 0];
  };
  for (let i = 0; i < sides; i += 1) {
    const a0 = (i / sides) * Math.PI * 2, a1 = ((i + 1) / sides) * Math.PI * 2;
    const mid = dir((a0 + a1) / 2);
    out.push({ n: mid, quad: [at(a0, -len / 2), at(a1, -len / 2), at(a1, len / 2), at(a0, len / 2)], color });
    const cap = (t, sign) => {
      const centre = axis === "y" ? [cx, cy + t, cz] : axis === "x" ? [cx + t, cy, cz] : [cx, cy, cz + t];
      const n = axis === "y" ? [0, sign, 0] : axis === "x" ? [sign, 0, 0] : [0, 0, sign];
      out.push({ n, quad: sign > 0 ? [centre, at(a0, t), at(a1, t), at(a1, t)] : [centre, at(a1, t), at(a0, t), at(a0, t)], color });
    };
    cap(len / 2, 1);
    cap(-len / 2, -1);
  }
  return out;
};

const MODELS = {
  lathe: [...box(0, 0.12, 0, 1, 0.24, 0.8, DARK), ...box(0, 0.4, 0, 0.95, 0.32, 0.5, BODY), ...box(-0.38, 0.72, -0.05, 0.22, 0.4, 0.4, STEEL), ...cyl(0.05, 0.62, 0.1, 0.07, 0.6, "x", STEEL), ...box(0.38, 0.62, 0.1, 0.16, 0.2, 0.24, ORANGE), ...box(0.1, 0.85, -0.25, 0.5, 0.06, 0.1, WHITE)],
  mill: [...box(0, 0.1, 0, 0.9, 0.2, 0.9, DARK), ...box(0, 0.3, 0.05, 0.6, 0.2, 0.55, STEEL), ...box(0, 0.62, -0.3, 0.45, 0.8, 0.28, BODY), ...box(0, 0.78, -0.02, 0.2, 0.2, 0.3, ORANGE), ...cyl(0, 0.52, 0.1, 0.05, 0.3, "y", STEEL), ...box(0.38, 0.75, 0.2, 0.18, 0.26, 0.08, WHITE)],
  saw: [...box(0, 0.25, 0, 1, 0.5, 0.5, BODY), ...box(-0.3, 0.7, 0, 0.12, 0.4, 0.12, DARK), ...cyl(-0.1, 0.62, 0, 0.3, 0.05, "z", STEEL, 14), ...box(0.1, 0.55, 0.28, 0.9, 0.1, 0.12, DARK), ...box(0.35, 0.58, -0.28, 0.3, 0.16, 0.12, ORANGE)],
  weld: [...box(0, 0.04, 0, 1, 0.08, 1, DARK), ...box(-0.45, 0.45, 0, 0.06, 0.9, 0.9, STEEL), ...box(0, 0.45, -0.45, 0.9, 0.9, 0.06, STEEL), ...box(0.1, 0.3, 0.1, 0.4, 0.6, 0.4, BODY), ...box(0.1, 0.65, 0.1, 0.5, 0.06, 0.5, WHITE), ...cyl(0.35, 0.5, 0.35, 0.05, 0.6, "y", ORANGE), ...box(0.4, 0.88, 0.4, 0.1, 0.1, 0.1, RED)],
  paint: [...box(0, 0.05, 0, 1, 0.1, 1, DARK), ...box(-0.47, 0.55, 0, 0.06, 0.9, 1, WHITE), ...box(0.47, 0.55, 0, 0.06, 0.9, 1, WHITE), ...box(0, 0.55, -0.47, 0.88, 0.9, 0.06, WHITE), ...box(0, 1.0, 0, 1, 0.08, 1, BODY), ...box(0, 0.4, 0.1, 0.3, 0.5, 0.3, GREEN), ...cyl(0.3, 0.8, 0, 0.04, 0.3, "y", RED)],
  rack: [...[-0.45, 0.45].flatMap((x) => [-0.4, 0.4].flatMap((z) => box(x, 0.5, z, 0.06, 1, 0.06, ORANGE))), ...[0.05, 0.38, 0.7, 0.98].flatMap((y) => box(0, y, 0, 0.95, 0.05, 0.85, STEEL)), ...box(-0.2, 0.2, 0, 0.35, 0.25, 0.5, WOOD), ...box(0.2, 0.53, 0, 0.3, 0.25, 0.5, WOOD), ...box(-0.15, 0.85, 0, 0.3, 0.2, 0.4, WOOD)],
  conveyor: [...box(0, 0.35, 0, 1, 0.06, 0.55, DARK), ...box(0, 0.4, 0.3, 1, 0.1, 0.05, STEEL), ...box(0, 0.4, -0.3, 1, 0.1, 0.05, STEEL), ...[-0.45, -0.15, 0.15, 0.45].flatMap((x) => cyl(x, 0.34, 0, 0.06, 0.5, "z", STEEL, 8)), ...[-0.45, 0.45].flatMap((x) => [-0.25, 0.25].flatMap((z) => box(x, 0.17, z, 0.05, 0.34, 0.05, STEEL))), ...box(0.1, 0.5, 0, 0.22, 0.16, 0.3, WOOD)],
  assembly: [...box(0, 0.65, 0, 1, 0.08, 0.7, WOOD), ...[-0.44, 0.44].flatMap((x) => [-0.28, 0.28].flatMap((z) => box(x, 0.3, z, 0.07, 0.6, 0.07, STEEL))), ...box(0, 0.5, 0, 0.9, 0.04, 0.6, STEEL), ...box(-0.25, 0.8, -0.1, 0.25, 0.2, 0.25, BODY), ...cyl(0.25, 0.75, 0.1, 0.07, 0.1, "y", ORANGE), ...box(0, 0.98, -0.3, 0.6, 0.05, 0.1, WHITE)],
  test: [...box(0, 0.4, 0, 1, 0.8, 0.7, DARK), ...box(0, 0.83, -0.1, 0.95, 0.06, 0.5, STEEL), ...box(-0.28, 1.0, -0.15, 0.3, 0.3, 0.04, BODY), ...box(-0.28, 1.0, -0.12, 0.26, 0.24, 0.02, GREEN), ...box(0.25, 0.92, 0.0, 0.3, 0.12, 0.3, ORANGE), ...cyl(0.25, 0.96, 0, 0.05, 0.1, "y", WHITE), ...box(0.3, 0.55, 0.36, 0.3, 0.12, 0.02, WHITE)],
};

function glb(triangles) {
  const pos = [], nor = [], col = [], idx = [];
  for (const t of triangles) {
    const base = pos.length / 3;
    for (const p of t.quad) { pos.push(...p); nor.push(...t.n); col.push(...t.color); }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const f32 = (a) => Buffer.from(new Float32Array(a).buffer);
  const u16 = Buffer.from(new Uint16Array(idx).buffer);
  const pad = (b) => (b.length % 4 ? Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]) : b);
  const bp = pad(f32(pos)), bn = pad(f32(nor)), bc = pad(f32(col)), bi = pad(u16);
  const bin = Buffer.concat([bp, bn, bc, bi]);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) for (let k = 0; k < 3; k += 1) { min[k] = Math.min(min[k], pos[i + k]); max[k] = Math.max(max[k], pos[i + k]); }
  const json = {
    asset: { version: "2.0", generator: "helix build-kit" },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 }, indices: 3, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.85 } }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: bp.length, target: 34962 },
      { buffer: 0, byteOffset: bp.length, byteLength: bn.length, target: 34962 },
      { buffer: 0, byteOffset: bp.length + bn.length, byteLength: bc.length, target: 34962 },
      { buffer: 0, byteOffset: bp.length + bn.length + bc.length, byteLength: bi.length, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: pos.length / 3, type: "VEC3", min, max },
      { bufferView: 1, componentType: 5126, count: nor.length / 3, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: col.length / 3, type: "VEC3" },
      { bufferView: 3, componentType: 5123, count: idx.length, type: "SCALAR" },
    ],
  };
  const j = Buffer.from(JSON.stringify(json));
  const jp = Buffer.concat([j, Buffer.alloc((4 - (j.length % 4)) % 4, 0x20)]);
  const head = Buffer.alloc(12);
  head.write("glTF", 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + jp.length + 8 + bin.length, 8);
  const jh = Buffer.alloc(8); jh.writeUInt32LE(jp.length, 0); jh.write("JSON", 4);
  const bh = Buffer.alloc(8); bh.writeUInt32LE(bin.length, 0); bh.write("BIN\0", 4);
  return Buffer.concat([head, jh, jp, bh, bin]);
}

const out = new URL("../web/public/kit/", import.meta.url);
mkdirSync(out, { recursive: true });
for (const [key, parts] of Object.entries(MODELS)) {
  const file = glb(parts);
  writeFileSync(new URL(`${key}.glb`, out), file);
  console.log(`${key}.glb  ${parts.length} faces  ${file.length} bytes`);
}
