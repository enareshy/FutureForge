import { useCallback, useEffect, useRef, useState } from "react";
import { mes } from "../api.js";
import { useFloorLive, useLive } from "../live/useLive.ts";

/** The plant as it is now: the factory tree, its resources and the live state of its machines. A live event reloads the state, so badges follow the floor. */
export function useWorld() {
  const [data, setData] = useState({ status: "loading", tree: [], resources: [], state: null, error: null });
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const loadAll = useCallback(async () => {
    try {
      const [tree, res, state] = await Promise.all([mes.factoryTree(), mes.resources("?pageSize=500"), mes.worldState()]);
      if (alive.current) setData({ status: "ready", tree: tree.items || [], resources: res.items || [], state, error: null });
    } catch (error) {
      if (alive.current) setData((d) => ({ ...d, status: "error", error }));
    }
  }, []);
  const loadState = useCallback(async () => {
    try {
      const state = await mes.worldState();
      if (alive.current) setData((d) => ({ ...d, state }));
    } catch { /* the next event or reload tries again */ }
  }, []);

  useEffect(() => { loadAll(); }, [loadAll]);
  useLive("machine.state", loadState);
  useFloorLive(loadState);
  return { ...data, reload: loadAll };
}
