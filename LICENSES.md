# Third-party licences

What the plant world (D8) and the living factory (D9) bring in from outside, and under which licence.

| What | Where | Licence |
| --- | --- | --- |
| `@recast-navigation/core`, `@recast-navigation/three`, `@recast-navigation/generators` (0.44.0) — walking floor and crowd agents (Recast / Detour) | npm | MIT |
| three, @react-three/fiber, @react-three/drei | npm | MIT |
| The machine kit (`web/public/kit/*.glb`) — nine low-poly models built by `scripts/build-kit.mjs` | this repository | made here, same licence as the product |

## Characters

The people in the living factory are drawn as procedural low-poly figures (instanced boxes posed in code, `web/src/world/living/animationMap.js`). They are **not**
the Quaternius Universal Base Characters and Universal Animation Library (both CC0) that the plan called for: those packs are served behind a download page that
cannot be fetched by a script, so no file was copied. `animationMap.js` is the one place that maps the four actions (idle, walk, carry, work) to poses, and
already holds the Quaternius clip names (`Idle_Loop`, `Walk_Loop`, `Walk_Carry_Loop`, `Interact`); when the GLB files are added under `web/public/people/`
this table is where they are connected, and this file is where their licence (CC0 1.0, no attribution required) is listed.
