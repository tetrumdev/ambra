import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RemoteApp } from "../src/remote/RemoteApp";

test("the remote requests one code per attempt and cancels an outstanding retry on unmount", async () => {
  const dom = new Window({ url: "http://localhost/" });
  const originalFetch = globalThis.fetch;
  const signals: AbortSignal[] = [];
  Object.assign(globalThis, {
    window: dom, document: dom.document, navigator: dom.navigator,
    localStorage: dom.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  });
  globalThis.fetch = (async (_input, init) => {
    signals.push(init!.signal!);
    if (signals.length === 1) return Response.json({ error: "Offline" }, { status: 503 });
    return new Promise<Response>((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
    });
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(StrictMode, null, createElement(RemoteApp))));
    expect(signals).toHaveLength(1);
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Offline");
    await act(async () => host.querySelector("button")!.click());
    expect(signals).toHaveLength(2);
    expect(host.querySelector("[role=status]")?.textContent).toContain("Asking");
    expect(signals[1].aborted).toBe(false);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.happyDOM.abort();
  }
  expect(signals[1].aborted).toBe(true);
});
