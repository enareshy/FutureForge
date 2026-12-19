// Builds the 3D models of the factory layout editor (D8) into web/public/models from Kenney's CC0 packs, and writes web/public/models/LICENSES.md.
//
//   node scripts/build-models.mjs --from <folder holding the unzipped packs>
//
// The folder holds the packs as Kenney ships them: factory-kit/ (Factory Kit 3.0, which now includes the Conveyor Kit), furniture-kit/ and mini-characters/,
// each from https://kenney.nl/assets/<pack>. Each model is read, its texture is embedded, animations and unused data are dropped, vertices are welded and
// the result is compressed with meshopt (EXT_meshopt_compression, decoded in the browser by three.js's bundled MeshoptDecoder: no download at run time).
// The built files are committed, so nobody needs to run this unless a model changes.
import { mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { dedup, prune, weld, meshopt } from "@gltf-transform/functions";
import { MeshoptEncoder } from "meshoptimizer";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : null; };
const from = arg("--from");
if (!from) { console.error("Usage: node scripts/build-models.mjs --from <folder with factory-kit/, furniture-kit/, mini-characters/>"); process.exit(2); }

const PACKS = {
  factory: { dir: "factory-kit/Models/GLB format", preview: (f) => `factory-kit/Previews/${f}.png`, name: "Factory Kit 3.0 (includes the Conveyor Kit)", url: "https://kenney.nl/assets/factory-kit" },
  furniture: { dir: "furniture-kit/Models/GLTF format", preview: (f) => `furniture-kit/Isometric/${f}_NE.png`, name: "Furniture Kit", url: "https://kenney.nl/assets/furniture-kit" },
  characters: { dir: "mini-characters/Models/GLB format", preview: (f) => `mini-characters/Previews/${f}.png`, name: "Mini Characters", url: "https://kenney.nl/assets/mini-characters" },
};

// model key (what shared/layout/library.json names) -> the pack and file it is built from
const MODELS = {
  lathe: ["factory", "machine"],
  cnc_mill: ["factory", "machine-window"],
  saw: ["factory", "machine-window-bar"],
  press: ["factory", "piston-square"],
  weld_cell: ["factory", "machine-connection-pipe"],
  robot: ["factory", "robot-arm-a"],
  paint_booth: ["factory", "machine-fortified"],
  test_bench: ["factory", "scanner-low"],
  screen: ["factory", "screen-wide"],
  conveyor_straight: ["factory", "conveyor-long"],
  conveyor_curve: ["factory", "conveyor-corner"],
  conveyor_junction: ["factory", "conveyor-junction-t"],
  pallet: ["factory", "box-large"],
  dock_door: ["factory", "door-wide-closed"],
  door: ["factory", "door"],
  column: ["factory", "structure-tall"],
  assembly_table: ["furniture", "tableCross"],
  packing_table: ["furniture", "table"],
  inspection_bench: ["furniture", "desk"],
  break_table: ["furniture", "tableRound"],
  rack: ["furniture", "bookcaseOpen"],
  wall: ["furniture", "wall"],
  worker: ["characters", "character-worker"],
  person_a: ["characters", "character-male-a"],
  person_b: ["characters", "character-female-a"],
};

await MeshoptEncoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "meshopt.encoder": MeshoptEncoder });
const out = join(root, "web", "public", "models");
mkdirSync(join(out, "previews"), { recursive: true });

const rows = [];
let total = 0;
for (const [key, [pack, file]] of Object.entries(MODELS)) {
  const src = join(from, PACKS[pack].dir, `${file}.glb`);
  if (!existsSync(src)) throw new Error(`Missing ${src}`);
  const doc = await io.read(src); // external textures (Textures/colormap.png) are read and will be embedded in the GLB
  for (const a of doc.getRoot().listAnimations()) a.dispose();
  await doc.transform(prune(), dedup(), weld(), meshopt({ encoder: MeshoptEncoder, level: "medium" }));
  const bytes = await io.writeBinary(doc);
  const preview = join(from, PACKS[pack].preview(file));
  if (existsSync(preview)) copyFileSync(preview, join(out, "previews", `${key}.png`)); // the small picture the library panel shows
  writeFileSync(join(out, `${key}.glb`), bytes);
  const before = readFileSync(src).length;
  total += bytes.length;
  rows.push({ key, pack, file, before, after: bytes.length });
  console.log(`${key.padEnd(18)} ${PACKS[pack].name} / ${file}.glb  ${(before / 1024).toFixed(1)} KB -> ${(bytes.length / 1024).toFixed(1)} KB`);
}

const licence = [
  "# Licences of the 3D models",
  "",
  "Every model in this folder is built by `scripts/build-models.mjs` from a pack by Kenney (www.kenney.nl), released under",
  "**Creative Commons Zero (CC0 1.0)**: free for personal, educational and commercial use, no attribution required",
  "(http://creativecommons.org/publicdomain/zero/1.0/). We credit Kenney anyway. The build only embeds the texture, drops animations and",
  "compresses the mesh (meshopt); the shapes are Kenney's. The small pictures in `previews/` are Kenney's own previews of the same models",
  "(same packs, same licence).",
  "",
  "| File | Source pack | Source model | Licence |",
  "| --- | --- | --- | --- |",
  ...rows.map((r) => `| \`${r.key}.glb\` | [${PACKS[r.pack].name}](${PACKS[r.pack].url}) | \`${r.file}.glb\` | CC0 1.0 |`),
  "",
  "A customer's own models (added by its administrator in the layout editor) are stored with that customer's data, not here; the customer is",
  "responsible for their licence.",
  "",
].join("\n");
writeFileSync(join(out, "LICENSES.md"), licence);
console.log(`\n${rows.length} models, ${(total / 1024).toFixed(0)} KB in all. Wrote ${join("web", "public", "models", "LICENSES.md")}.`);
