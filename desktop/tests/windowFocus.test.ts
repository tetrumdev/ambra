import { expect, test } from "bun:test";
import { followWindowFocus } from "../src/utils/graphicsTier";

test("on Windows, grabbing the title bar never marks the window inactive, but leaving it does", async () => {
  const saved = ["document", "window", "navigator"].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const marks = new Set<string>();
  let focused = true;
  const page = new EventTarget();
  define("navigator", { userAgent: "Windows NT 10.0" });
  define("document", { hasFocus: () => focused, documentElement: {
    toggleAttribute: (name: string, on: boolean) => { if (on) marks.add(name); else marks.delete(name); },
    setAttribute: (name: string) => marks.add(name),
    removeAttribute: (name: string) => marks.delete(name),
  } });
  define("window", Object.assign(page, { setTimeout: globalThis.setTimeout }));
  try {
    followWindowFocus();
    const set = (value: boolean) => { focused = value; page.dispatchEvent(new Event(value ? "focus" : "blur")); };
    set(false);
    expect(marks.size).toBe(0);
    await Bun.sleep(10);
    set(true);
    await Bun.sleep(200);
    expect(marks.size).toBe(0);
    set(false);
    await Bun.sleep(200);
    expect(marks.has("data-window-inactive")).toBe(true);
    set(true);
    expect(marks.has("data-window-inactive")).toBe(false);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
