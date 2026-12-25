// The places in the 3D factory (D16): each department's outline painted on the floor in its helper's colour at low opacity, with a soft edge glow in its
// light colour; a label that always faces the camera (a real button: Tab to it, Enter selects); and a gold quest mark with the count when quests wait
// there, gently bobbing (the bob stops when the device asks for reduced motion, see game.css). Drawn inside FactoryScene; it never starts a second scene.
import React, { useMemo } from "react";
import * as THREE from "three";
import { Html } from "@react-three/drei";
import { LIGHT_COLOR } from "./placesModel.ts";

function Area({ p, selected }) {
  const o = p.outline;
  const w = Math.max(0.5, o.x1 - o.x0), d = Math.max(0.5, o.y1 - o.y0);
  const cx = (o.x0 + o.x1) / 2, cz = (o.y0 + o.y1) / 2;
  const edge = useMemo(() => new THREE.EdgesGeometry(new THREE.PlaneGeometry(w, d)), [w, d]);
  const light = LIGHT_COLOR[p.light] ?? LIGHT_COLOR.ok;
  return (
    <group position={[cx, 0.012, cz]} rotation={[-Math.PI / 2, 0, 0]}>
      <mesh renderOrder={1}>
        <planeGeometry args={[w, d]} />
        <meshBasicMaterial color={p.helper.color} transparent opacity={selected ? 0.28 : 0.16} depthWrite={false} toneMapped={false} />
      </mesh>
      <lineSegments geometry={edge} renderOrder={2}>
        <lineBasicMaterial color={light} transparent opacity={selected ? 1 : 0.85} toneMapped={false} />
      </lineSegments>
      {/* the glow: a slightly larger, fainter rim in the light colour */}
      <mesh position={[0, 0, -0.001]} renderOrder={0}>
        <planeGeometry args={[w + 0.6, d + 0.6]} />
        <meshBasicMaterial color={light} transparent opacity={p.light === "ok" ? 0.05 : 0.12} depthWrite={false} toneMapped={false} />
      </mesh>
    </group>
  );
}

export default function PlaceLayer({ places, selected, onSelect }) {
  // a department the person may not read is not drawn in 3D (it has nothing to say to them); the flat map and the menu still list it
  const shown = places.filter((p) => p.outline && !p.restricted);
  return (
    <group>
      {shown.map((p) => <Area key={p.key} p={p} selected={selected === p.key} />)}
      {shown.map((p, i) => {
        const o = p.outline;
        // the label stands at the back edge of the place, a little higher for every other place, so labels of neighbours do not sit on each other
        return (
          <Html key={`l:${p.key}`} position={[(o.x0 + o.x1) / 2, 3 + (i % 2) * 1.6, o.y0 + Math.min(1.5, (o.y1 - o.y0) / 3)]} center zIndexRange={[30, 10]}>
            <div className="game-place-tag">
              {p.quest_count > 0 ? <span className="game-quest-mark" aria-hidden data-quest-mark={p.key}>{p.quest_count}</span> : null}
              <button type="button" className={`game-place-label${selected === p.key ? " is-selected" : ""}`} data-light={p.light} data-place={p.key}
                aria-pressed={selected === p.key} aria-label={`${p.name}: ${p.light_word}${p.quest_count ? `, ${p.quest_count} quest${p.quest_count === 1 ? "" : "s"}` : ""}`}
                onClick={() => onSelect(p.key)}>
                <span className="game-place-dot" style={{ background: LIGHT_COLOR[p.light] }} aria-hidden />
                <span className="game-place-name">{p.name}</span>
                <span className="game-place-word">{p.light_word}</span>
              </button>
            </div>
          </Html>
        );
      })}
    </group>
  );
}
