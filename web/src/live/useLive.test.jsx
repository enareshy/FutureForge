import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, waitFor, act } from "@testing-library/react";

vi.mock("../api.js", () => ({ getToken: () => "token" }));
import { useLive } from "./useLive.ts";

// Every fetch of /api/live is a stream that stays open until its signal aborts, as the real one does.
let open;
beforeEach(() => {
  open = 0;
  vi.stubGlobal("fetch", vi.fn(async (_url, { signal }) => {
    open += 1;
    const body = new ReadableStream({
      start(c) {
        signal.addEventListener("abort", () => { open -= 1; c.error(new DOMException("aborted", "AbortError")); });
      },
    });
    return { ok: true, body };
  }));
});
afterEach(() => vi.unstubAllGlobals());

function Listener() {
  useLive("alert.raised", () => {});
  return null;
}

describe("the shared live connection", () => {
  it("keeps one stream open however often screens close and open (sign-in, sign-out, a view switch), and none once all are gone", async () => {
    let view = render(<Listener />);
    await waitFor(() => expect(open).toBe(1));
    for (let i = 0; i < 5; i += 1) {
      view.unmount();
      view = render(<Listener />); // at once, before the old stream has ended
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    }
    await waitFor(() => expect(open).toBe(1));
    view.unmount();
    await waitFor(() => expect(open).toBe(0));
  });
});
