// The people of the living factory (D9) as rigged, animated characters: Quaternius Universal Base Characters with clips from the Universal Animation
// Library (CC0, web/public/people). A fixed pool of characters is handed to the people nearest the camera each frame; each plays the clip of what its
// person is doing (animationMap.js says which), cross-fading when that changes, and is animated only while it is on screen. Everyone else is drawn as a
// simple shape by the caller, so fifty people cost the same as the pool.
import * as THREE from "three";
import { clone as cloneSkinned } from "three/examples/jsm/utils/SkeletonUtils.js";
import { clipFor, roleColor } from "./animationMap.js";

export const PERSON_HEIGHT = 1.75; // metres
const FADE = 0.25; // seconds of cross-fade between two clips
const BOOTS = new THREE.Color("#2a2724");

/**
 * Work clothes: the free base characters come without an outfit, so the body is drawn as a coverall in the person's role colour with dark boots, by height
 * on the character's rest pose (below the neck: coverall, gloves included; below the ankle: boots). The head keeps its own texture. Returns the material
 * and its colour, which the pool sets to the role of whoever it is given to.
 */
export function dressMaterial(source, geometry) {
  const mat = source.clone();
  geometry.computeBoundingBox();
  const b = geometry.boundingBox;
  const h = b.max.y - b.min.y;
  const uniforms = { uCoverall: { value: new THREE.Color("#2f7fd6") }, uBoots: { value: BOOTS }, uNeck: { value: b.min.y + h * 0.835 }, uAnkle: { value: b.min.y + h * 0.055 } };
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader.replace("#include <common>", "#include <common>\nvarying float vRestY;").replace("#include <begin_vertex>", "#include <begin_vertex>\nvRestY = position.y;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying float vRestY;\nuniform vec3 uCoverall;\nuniform vec3 uBoots;\nuniform float uNeck;\nuniform float uAnkle;")
      .replace("#include <map_fragment>", `#include <map_fragment>
        if (vRestY < uNeck) {
          float lum = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
          diffuseColor.rgb = (vRestY < uAnkle ? uBoots : uCoverall) * (0.82 + 0.36 * lum);
        }`);
  };
  mat.customProgramCacheKey = () => "ff-coverall";
  mat.roughness = 0.8;
  return { material: mat, color: uniforms.uCoverall.value };
}

export class CharacterPool {
  /** `sources`: the character scenes (a person gets one by their id); `clips`: the AnimationClips by name; `size`: how many can be animated at once. */
  constructor(sources, clips, size) {
    this.group = new THREE.Group();
    this.group.name = "people";
    this.clips = new Map(clips.map((c) => [c.name, c]));
    this.slots = [];
    this.byPerson = new Map();
    this.frustum = new THREE.Frustum();
    this.matrix = new THREE.Matrix4();
    this.head = new THREE.Vector3();
    for (let i = 0; i < size; i += 1) {
      const src = sources[i % sources.length];
      const model = cloneSkinned(src.scene);
      model.scale.setScalar(src.scale);
      let body = null;
      model.traverse((o) => {
        if (!o.isMesh) return;
        o.castShadow = true;
        o.frustumCulled = false;
        o.userData.slot = i;
        if (!body || o.geometry.attributes.position.count > body.geometry.attributes.position.count) body = o;
      });
      // the body (the mesh with the most vertices) wears the coverall; each character has its own, coloured for whoever it is given to
      const dressed = body ? dressMaterial(body.material, body.geometry) : null;
      if (dressed) body.material = dressed.material;
      const root = new THREE.Group();
      root.add(model);
      root.visible = false;
      root.userData.slot = i;
      this.group.add(root);
      this.slots.push({ root, mixer: new THREE.AnimationMixer(model), action: null, clip: null, person: null, coverall: dressed?.color ?? null });
    }
  }

  /** The height of a character scene in its own units, so it can be scaled to PERSON_HEIGHT. */
  static scaleOf(scene) {
    const box = new THREE.Box3().setFromObject(scene, true);
    const h = box.max.y - box.min.y;
    return h > 0 ? PERSON_HEIGHT / h : 1;
  }

  /** Which person a picked mesh belongs to. */
  personOf(object) {
    for (let o = object; o; o = o.parent) if (o.userData?.slot != null) return this.slots[o.userData.slot]?.person ?? null;
    return null;
  }

  /**
   * Place the people of `list` ({ id, person, x, z, heading, action }), nearest first, on the pool; the rest are left to the caller. Returns the ids
   * drawn here. Mixers advance only for characters inside the camera's view.
   */
  update(list, dt, camera, floorY = 0) {
    this.frustum.setFromProjectionMatrix(this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const wanted = list.slice(0, this.slots.length);
    const keep = new Set(wanted.map((s) => s.id));
    for (const [id, i] of this.byPerson) if (!keep.has(id)) { this.byPerson.delete(id); this.release(this.slots[i]); }
    const free = this.slots.map((_, i) => i).filter((i) => !this.slots[i].person);
    const drawn = new Set();
    for (const s of wanted) {
      let i = this.byPerson.get(s.id);
      if (i == null) { i = free.shift(); if (i == null) continue; this.byPerson.set(s.id, i); }
      const slot = this.slots[i];
      if (slot.person?.role !== s.person.role || slot.person?.id !== s.person.id) slot.coverall?.set(roleColor(s.person.role));
      slot.person = s.person;
      slot.root.visible = true;
      slot.root.position.set(s.x, floorY, s.z);
      slot.root.rotation.set(0, s.heading, 0);
      this.play(slot, clipFor(s.person.role, s.action));
      this.head.set(s.x, floorY + 1, s.z);
      if (this.frustum.containsPoint(this.head)) slot.mixer.update(dt);
      drawn.add(s.id);
    }
    return drawn;
  }

  play(slot, name) {
    if (slot.clip === name) return;
    const clip = this.clips.get(name) ?? this.clips.get(clipFor("operator", "idle"));
    if (!clip) return;
    const next = slot.mixer.clipAction(clip);
    next.reset().setEffectiveWeight(1).fadeIn(slot.action ? FADE : 0).play();
    if (slot.action && slot.action !== next) slot.action.fadeOut(FADE);
    slot.action = next;
    slot.clip = name;
  }

  release(slot) {
    slot.person = null;
    slot.root.visible = false;
  }

  dispose() {
    for (const s of this.slots) s.mixer.stopAllAction();
    this.group.clear();
  }
}
