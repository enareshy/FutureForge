// How much the 3D view may spend on looks. "high" on a laptop or desktop: ambient occlusion, a glow on the status lights, a large soft shadow map. "low" on a
// touch tablet or phone or a weak machine, to keep 30 fps there. localStorage ff.3d.quality = "high" | "low" forces one.
export function qualityTier(win = typeof window === "undefined" ? null : window) {
  if (!win) return "low";
  const forced = win.localStorage?.getItem?.("ff.3d.quality");
  if (forced === "high" || forced === "low") return forced;
  const coarse = win.matchMedia?.("(pointer: coarse)")?.matches;
  const small = Math.min(win.screen?.width ?? 1920, win.screen?.height ?? 1080) < 800;
  const weak = (win.navigator?.hardwareConcurrency ?? 8) <= 2 || (win.navigator?.deviceMemory ?? 8) <= 2; // a running view that still falls behind steps down by itself (FactoryScene)
  return coarse || small || weak ? "low" : "high";
}
