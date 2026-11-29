import { useCallback, useEffect, useState } from "react";

// Loads one section of the home page and says exactly what happened:
//   idle       not requested (the user has no such capability)
//   loading    waiting for the server
//   ready      data arrived - it may legitimately be empty or zero
//   forbidden  the server refused (403): the section is hidden, not shown as an error
//   error      the request failed - "we don't know", which must never read as zero
//
// Only read-only requests belong here, so `reload` is always safe to offer.
export function useSection(loader, enabled) {
  const [state, setState] = useState({ status: enabled ? "loading" : "idle", data: null, error: null });
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setState({ status: "idle", data: null, error: null });
      return undefined;
    }
    let live = true;
    setState((s) => ({ ...s, status: "loading", error: null }));
    Promise.resolve()
      .then(loader)
      .then((data) => live && setState({ status: "ready", data, error: null }))
      .catch((error) =>
        live && setState({ status: error?.status === 403 ? "forbidden" : "error", data: null, error })
      );
    return () => {
      live = false;
    };
    // The loader is recreated on every render; the section reloads only when
    // access changes or the user asks for it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { ...state, reload };
}
