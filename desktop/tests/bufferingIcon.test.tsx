import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

const dom = new Window({ url: "http://localhost/" });

beforeAll(() => {
  Object.assign(globalThis, {
    window: dom, document: dom.document, navigator: dom.navigator,
    HTMLElement: dom.HTMLElement, SVGElement: dom.SVGElement, getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
});
afterAll(() => { dom.happyDOM.abort(); });

test("a song that loads quickly leaves no endless animation behind", async () => {
  const { gsap } = await import("gsap");
  const { PlayerControls } = await import("../src/components/PlayerControls");
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as Element);
  const show = (buffering: boolean) => act(async () => root.render(
    <PlayerControls isPlaying buffering={buffering} onPrevious={() => {}} onTogglePlayback={() => {}} onNext={() => {}} />,
  ));
  const endless = () => gsap.globalTimeline.getChildren().filter(animation => animation.totalDuration() > 1e6).length;

  await show(true);
  expect(endless()).toBeGreaterThan(0);
  // Sooner than the second bar's turn, which starts after 0.6 s.
  await new Promise(resolve => setTimeout(resolve, 100));
  const bars = host.querySelectorAll("#playBtn path");
  expect(bars.length).toBe(2);
  expect(Number.parseFloat(bars[0].style.opacity)).toBeLessThan(1);
  for (const bar of bars) {
    expect(bar.hasAttribute("transform")).toBe(false);
    expect(bar.style.transform).toBe("");
  }
  await show(false);
  expect(endless()).toBe(0);
  await act(async () => root.unmount());
});
