// Floor textures made in the browser (nothing to download, nothing to license): a polished concrete slab with saw-cut joints, and the diagonal stripes of
// painted docks and buffer areas.
import * as THREE from "three";

const cache = new Map();

function canvas(size) {
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  return c;
}

/** Concrete: a warm grey with soft blotches, fine grain and a joint line on two edges (one tile = `tileMetres`). */
export function concreteTexture(tileMetres = 6) {
  const key = `concrete:${tileMetres}`;
  if (cache.has(key)) return cache.get(key);
  const size = 512;
  const c = canvas(size);
  const g = c.getContext("2d");
  if (!g) return null;
  g.fillStyle = "#b9b6b0";
  g.fillRect(0, 0, size, size);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 40; i += 1) {
    const x = rnd() * size, y = rnd() * size, r = 60 + rnd() * 160;
    const grd = g.createRadialGradient(x, y, 0, x, y, r);
    const tone = rnd() > 0.45 ? "255,255,255" : "70,64,58";
    grd.addColorStop(0, `rgba(${tone},${0.02 + rnd() * 0.025})`);
    grd.addColorStop(1, `rgba(${tone},0)`);
    g.fillStyle = grd;
    g.fillRect(0, 0, size, size);
  }
  const img = g.getImageData(0, 0, size, size);
  for (let i = 0; i < img.data.length; i += 4) {
    const n = (rnd() - 0.5) * 10;
    img.data[i] += n; img.data[i + 1] += n; img.data[i + 2] += n;
  }
  g.putImageData(img, 0, 0);
  g.fillStyle = "rgba(70,66,60,0.55)";
  g.fillRect(0, 0, size, 2);
  g.fillRect(0, 0, 2, size);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  t.userData.tileMetres = tileMetres;
  cache.set(key, t);
  return t;
}

/** Diagonal stripes of a colour on a darker floor, for docks and buffer areas (repeat it about once per metre). */
export function stripesTexture(color) {
  const key = `stripes:${color}`;
  if (cache.has(key)) return cache.get(key);
  const size = 128;
  const c = canvas(size);
  const g = c.getContext("2d");
  if (!g) return null;
  g.clearRect(0, 0, size, size);
  g.strokeStyle = color;
  g.lineWidth = 22;
  for (let k = -size; k < size * 2; k += 64) { g.beginPath(); g.moveTo(k, 0); g.lineTo(k + size, size); g.stroke(); }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  cache.set(key, t);
  return t;
}
