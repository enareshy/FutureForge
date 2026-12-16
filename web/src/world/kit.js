// The small built-in kit of the plant world: nine low-poly models (web/public/kit/<key>.glb, built by scripts/build-kit.mjs). `size` is the footprint and
// height in metres a model gets when it is dropped on the grid; a machine keeps the size saved in its layout.
export const KIT = [
  { key: "lathe", label: "Lathe", size: { w: 3, d: 1.4, h: 1.8 }, hint: /lathe|turn/i },
  { key: "mill", label: "Mill", size: { w: 2.2, d: 2, h: 2.4 }, hint: /mill|machining|cnc|\bmc\b/i },
  { key: "saw", label: "Saw", size: { w: 2.6, d: 1.2, h: 1.6 }, hint: /saw|cut/i },
  { key: "weld", label: "Weld cell", size: { w: 2.5, d: 2.5, h: 2.4 }, hint: /weld/i },
  { key: "paint", label: "Paint booth", size: { w: 3.5, d: 3, h: 3 }, hint: /paint|coat/i },
  { key: "rack", label: "Rack", size: { w: 2.4, d: 1.2, h: 3 }, hint: /rack|shelf|store|stock/i },
  { key: "conveyor", label: "Conveyor", size: { w: 6, d: 1, h: 1 }, hint: /conveyor|belt/i },
  { key: "assembly", label: "Assembly table", size: { w: 2.4, d: 1.4, h: 1.5 }, hint: /assembl|bench|assy/i },
  { key: "test", label: "Test bench", size: { w: 2, d: 1.4, h: 1.8 }, hint: /test|inspect|gauge/i },
];

export const KIT_KEYS = KIT.map((k) => k.key);
export const kitItem = (key) => KIT.find((k) => k.key === key) || null;
const FALLBACK = "mill";

/** The model a machine is drawn with: the one saved in its layout, else the one its name and code suggest, else a plain machine. */
export function modelOf(resource) {
  const saved = resource?.metadata?.layout?.model || resource?.saved;
  if (saved && kitItem(saved)) return saved;
  const text = `${resource?.name || resource?.label || ""} ${resource?.code || ""} ${resource?.model || ""}`;
  return KIT.find((k) => k.hint.test(text))?.key || FALLBACK;
}
