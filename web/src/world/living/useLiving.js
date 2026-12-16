import { useCallback, useEffect, useRef, useState } from "react";
import { mes } from "../../api.js";
import { useFloorLive, useLive } from "../../live/useLive.ts";

/** Who is on shift and what each is doing, from /world/living. It reloads on the live events that change tasks, and every 15 seconds as a safety net. */
export function useLiving(enabled = true) {
  const [data, setData] = useState({ people: [], pallets: [], traffic: [], at: null });
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(async () => {
    if (!enabled) return;
    try {
      const d = await mes.livingState();
      if (alive.current) setData(d);
    } catch { /* the next event or tick tries again */ }
  }, [enabled]);
  useEffect(() => {
    load();
    if (!enabled) return undefined;
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load, enabled]);
  useLive("machine.state", load);
  useLive("stock.moved", load);
  useFloorLive(load);
  return { ...data, reload: load };
}
