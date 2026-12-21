# Third-party licences

What the factory in 3D (D8 layout editor, D9 living factory, D10 simulation playback) brings in from outside, and under which licence.

| What | Where | Licence |
| --- | --- | --- |
| `@recast-navigation/core`, `@recast-navigation/three`, `@recast-navigation/generators` (0.44.0) — walking floor and crowd agents (Recast / Detour) | npm | MIT |
| three, @react-three/fiber, @react-three/drei | npm | MIT |
| @react-three/postprocessing, postprocessing (and n8ao, which they bring) — ambient occlusion, glow and tone mapping on laptops | npm | MIT (postprocessing: Zlib) |
| @gltf-transform/core, /functions, /extensions — build-time only, compress the models (`scripts/build-models.mjs`) | npm (dev) | MIT |
| The 3D models of the parts library (`web/public/models/*.glb`, and their previews) — Kenney's Factory Kit (with the Conveyor Kit), Furniture Kit and Mini Characters (the figures of the simulation playback) | kenney.nl | CC0 1.0 — every file is listed in `web/public/models/LICENSES.md` |
| The people of the living factory (`web/public/people/*.glb`) — Quaternius Universal Base Characters and Universal Animation Library (free "Standard" sets) | quaternius.com | CC0 1.0 — listed in `web/public/people/LICENSES.md` |
| sharp — build-time only, makes the people's textures small (`scripts/build-people.mjs`) | npm (dev) | Apache-2.0 |

## Placeholders

What is still drawn without a real model, and marked as such:

- **Forklifts** in Live and in the simulation playback: a simple model built in code (an orange body, a mast and the pallet it carries), as D9 allows; no CC0 forklift in the packs used.
- **People beyond 40 m** (or past the number animated at once): a simple capsule in their role's colour, as D9 asks.
- **A part whose model is missing or cannot load** (for example a customer's own GLB that fails): a box with pink warning stripes, and the editor names it.

## Characters

People in Live are the Quaternius *Universal Base Characters* (CC0 1.0), rigged, playing clips of the Quaternius *Universal Animation Library* (CC0 1.0):
idle, walk, work at a station, and pushing for carrying (the free set has no walk-while-carrying clip); maintenance kneels to fix, an inspector looks with a
torch. `web/src/world/living/animationMap.js` is the one file that maps actions to clips. The free base characters come without clothes, so their bodies are
drawn as work coveralls in the role's colour with dark boots (a shader on the body below the neck); the heads keep their own texture.
