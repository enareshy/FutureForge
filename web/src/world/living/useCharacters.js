// The character pool as a React hook, shared by Live (D9) and the simulation playback (D10): the two Quaternius characters and the clips (CC0,
// web/public/people), loaded once and cached, made into a pool of `size` animated characters.
import { useEffect, useMemo } from "react";
import { useGLTF } from "@react-three/drei";
import { CharacterPool } from "./characters.js";

/** The character pool, made once from the two characters and the clips (all CC0, Quaternius). */
export function useCharacterPool(size) {
  const male = useGLTF("/people/person_m.glb", false, true);
  const female = useGLTF("/people/person_f.glb", false, true);
  const library = useGLTF("/people/clips.glb", false, true);
  const pool = useMemo(() => new CharacterPool([male, female].map((g) => ({ scene: g.scene, scale: CharacterPool.scaleOf(g.scene) })), library.animations, size), [male, female, library, size]);
  useEffect(() => () => pool.dispose(), [pool]);
  return pool;
}
