import { expect, test } from "bun:test";
import { pointerMoved } from "../src/utils/pointerMoved";

const at = (screenX: number, movementX = 0) => ({ screenX, screenY: 50, movementX, movementY: 0 }) as PointerEvent;

test("a move counts even when the WebView reports no movement, a page shifting under a still pointer doesn't", () => {
  expect(pointerMoved(at(100))).toBe(false);
  expect(pointerMoved(at(100))).toBe(false);
  const move = at(107);
  expect(pointerMoved(move)).toBe(true);
  expect(pointerMoved(move)).toBe(true);
  expect(pointerMoved(at(107))).toBe(false);
  expect(pointerMoved(at(107, 3))).toBe(true);
});
