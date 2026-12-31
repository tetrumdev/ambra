import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/" });
beforeAll(() => {
  Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, HTMLElement: dom.HTMLElement, Element: dom.Element });
});
afterAll(() => { dom.happyDOM.abort(); });

test("only shortcuts that do something, with no other modifiers, wake the player", async () => {
  const { onShortcutUsed } = await import("../src/utils/keyboardNav");
  let woken = 0;
  const stop = onShortcutUsed(() => { woken++; });
  let answers = true;
  dom.addEventListener("keydown", event => { if (answers) event.preventDefault(); });
  const press = async (init: { code: string; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; repeat?: boolean }) => {
    const before = woken;
    dom.dispatchEvent(new dom.KeyboardEvent("keydown", { cancelable: true, ...init }));
    await new Promise(resolve => setTimeout(resolve, 5));
    return woken > before;
  };
  expect(await press({ code: "Space" })).toBe(true);
  expect(await press({ code: "ArrowUp", ctrlKey: true })).toBe(true);
  expect(await press({ code: "Space", repeat: true })).toBe(false);
  expect(await press({ code: "Space", altKey: true })).toBe(false);
  expect(await press({ code: "Space", metaKey: true })).toBe(false);
  expect(await press({ code: "Tab" })).toBe(false);
  expect(await press({ code: "Tab", altKey: true })).toBe(false);
  expect(await press({ code: "AltLeft", altKey: true })).toBe(false);
  expect(await press({ code: "KeyH" })).toBe(false);
  // Bound, but with nothing here to act on.
  answers = false;
  expect(await press({ code: "ArrowDown" })).toBe(false);
  answers = true;
  // The key that closes the player stops the listener before its wake would run.
  dom.addEventListener("keydown", stop, { once: true });
  expect(await press({ code: "KeyF" })).toBe(false);
  expect(await press({ code: "Space" })).toBe(false);
});
