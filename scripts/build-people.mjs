// Builds the people of the living factory (D9) into web/public/people from Quaternius' CC0 packs, and adds them to web/public/models/LICENSES.md's sibling
// web/public/people/LICENSES.md.
//
//   node scripts/build-people.mjs --from <folder holding the unzipped packs>
//
// The folder holds "Universal Base Characters[Standard]" and "Universal Animation Library[Standard]" as Quaternius ships them (free, CC0, from
// https://quaternius.itch.io/universal-base-characters and https://quaternius.itch.io/universal-animation-library). The characters keep their skeleton
// (the Unreal/Godot one the animation library is made for); textures are made 512 px and WebP, meshes are meshopt compressed. The clips the factory uses
// (web/src/world/living/animationMap.js) go into one small file of their own, shared by every person.
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { dedup, prune, weld, meshopt, resample } from "@gltf-transform/functions";
import { EXTTextureWebP } from "@gltf-transform/extensions";
import { MeshoptEncoder } from "meshoptimizer";
import { execFileSync } from "node:child_process";

// sharp runs in a process of its own: once the gltf-transform modules are loaded, two copies of libvips clash in one process ("colourspace: parameter
// space not set").
const shrink = (src, dst) => execFileSync(process.execPath, ["--input-type=module", "-e",
  `import sharp from "sharp"; await sharp(process.argv[1]).resize(512, 512, { fit: "inside", withoutEnlargement: true }).webp({ quality: 82 }).toFile(process.argv[2]);`, src, dst], { cwd: root, stdio: "inherit" });

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : null; };
const from = arg("--from");
if (!from) { console.error("Usage: node scripts/build-people.mjs --from <folder with the two unzipped Quaternius packs>"); process.exit(2); }

const CHARS = join(from, "Universal Base Characters[Standard]", "Base Characters", "Godot - UE");
const ANIM = join(from, "Universal Animation Library[Standard]", "Unreal-Godot", "UAL1_Standard.glb");
const PEOPLE = { person_m: "Superhero_Male_FullBody.gltf", person_f: "Superhero_Female_FullBody.gltf" };
// every clip animationMap.js may ask for (keep in step with it)
const CLIPS = ["Idle_Loop", "Walk_Loop", "Push_Loop", "Interact", "Fixing_Kneeling", "Idle_Torch_Loop"];

/** The character's description with its textures made small (WebP, at most 512 px) next to it. */
async function prepare(key, file) {
  const src = join(CHARS, file);
  if (!existsSync(src)) throw new Error(`Missing ${src}`);
  // the pack names some textures "X_png.png" that it ships as "X.png": point those at the file that is there
  const gltf = JSON.parse(readFileSync(src, "utf8"));
  for (const img of gltf.images ?? []) if (img.uri && !existsSync(join(CHARS, img.uri)) && existsSync(join(CHARS, img.uri.replace(/_png\.png$/, ".png")))) img.uri = img.uri.replace(/_png\.png$/, ".png");
  // every texture at most 512 px, as WebP (made from the files, before the model is read)
  const made = [];
  for (const img of gltf.images ?? []) {
    if (!img.uri || /normal|roughness/i.test(img.uri)) continue;
    const small = `.small-${key}-${img.uri.replace(/\.[a-z]+$/i, "")}.webp`;
    shrink(join(CHARS, img.uri), join(CHARS, small));
    img.uri = small;
    img.mimeType = "image/webp";
    made.push(join(CHARS, small));
  }
  gltf.extensionsUsed = [...new Set([...(gltf.extensionsUsed ?? []), "EXT_texture_webp"])];
  const fixed = join(CHARS, `.fixed-${file}`);
  writeFileSync(fixed, JSON.stringify(gltf));
  return { fixed, made };
}

const prepared = new Map();
for (const [key, file] of Object.entries(PEOPLE)) prepared.set(key, await prepare(key, file));
await MeshoptEncoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "meshopt.encoder": MeshoptEncoder });
const out = join(root, "web", "public", "people");
mkdirSync(out, { recursive: true });
const rows = [];

for (const [key, file] of Object.entries(PEOPLE)) {
  const { fixed, made } = prepared.get(key);
  const doc = await io.read(fixed);
  rmSync(fixed);
  for (const f of made) rmSync(f);
  for (const a of doc.getRoot().listAnimations()) a.dispose();
  // normal and roughness maps cost megabytes and do not show at factory distance
  for (const m of doc.getRoot().listMaterials()) { m.setNormalTexture(null); m.setMetallicRoughnessTexture(null); m.setRoughnessFactor(0.75); m.setMetallicFactor(0); }
  await doc.transform(prune(), dedup());
  doc.createExtension(EXTTextureWebP).setRequired(true);
  await doc.transform(weld(), meshopt({ encoder: MeshoptEncoder, level: "medium" }));
  const bytes = await io.writeBinary(doc);
  writeFileSync(join(out, `${key}.glb`), bytes);
  rows.push({ key, src: `Universal Base Characters / ${file}`, bytes: bytes.length });
  console.log(`${key}: ${(bytes.length / 1024).toFixed(0)} KB`);
}

{
  const doc = await io.read(ANIM);
  // a clip is dropped with its channels and samplers (disposing the clip alone leaves them holding their keyframes)
  for (const a of doc.getRoot().listAnimations()) if (!CLIPS.includes(a.getName())) { for (const c of a.listChannels()) c.dispose(); for (const s of a.listSamplers()) s.dispose(); a.dispose(); }
  // only the skeleton the clips move is needed: drop the mannequin's mesh and materials
  for (const n of doc.getRoot().listNodes()) { n.setMesh(null); n.setSkin(null); }
  // bones turn; only the root and the hips also move. Scale and the other bones' translation tracks are dropped (they only repeat the bind pose)
  for (const a of doc.getRoot().listAnimations()) for (const c of a.listChannels()) {
    const path = c.getTargetPath(), name = c.getTargetNode()?.getName() ?? "";
    if (path === "scale" || (path === "translation" && !/^(root|pelvis)$/i.test(name))) { c.getSampler()?.dispose(); c.dispose(); }
  }
  // keyframes that add nothing are dropped (resample), then the rest is compressed (meshopt)
  await doc.transform(prune(), dedup(), resample({ tolerance: 5e-4 }), prune(), meshopt({ encoder: MeshoptEncoder, level: "medium" }));
  const bytes = await io.writeBinary(doc);
  writeFileSync(join(out, "clips.glb"), bytes);
  const have = doc.getRoot().listAnimations().map((a) => a.getName());
  rows.push({ key: "clips", src: `Universal Animation Library / UAL1_Standard.glb (${have.join(", ")})`, bytes: bytes.length });
  console.log(`clips: ${have.join(", ")} — ${(bytes.length / 1024).toFixed(0)} KB`);
}

writeFileSync(join(out, "LICENSES.md"), [
  "# Licences of the people",
  "",
  "Built by `scripts/build-people.mjs` from two packs by Quaternius (quaternius.com), released under **Creative Commons Zero (CC0 1.0)**: free for any use,",
  "no attribution required (http://creativecommons.org/publicdomain/zero/1.0/). We credit Quaternius anyway. The build keeps the shapes and the skeleton; it",
  "makes the textures 512 px WebP, drops the normal and roughness maps, compresses the meshes (meshopt) and keeps only the clips the factory uses.",
  "",
  "| File | Source | Licence |",
  "| --- | --- | --- |",
  ...rows.map((r) => `| \`${r.key}.glb\` | ${r.src} — [Universal Base Characters](https://quaternius.itch.io/universal-base-characters), [Universal Animation Library](https://quaternius.itch.io/universal-animation-library) | CC0 1.0 |`),
  "",
].join("\n"));
console.log("Wrote web/public/people/LICENSES.md");
