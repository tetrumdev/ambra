import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { acceptsPlayPauseShortcut, moveTabFocus } from "../src/utils/keyboard";
import { installPointerCursor } from "../src/utils/keyboardNav";

const dom = new Window();

beforeAll(() => {
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    Node: dom.Node,
    HTMLInputElement: dom.HTMLInputElement,
    HTMLTextAreaElement: dom.HTMLTextAreaElement,
    getComputedStyle: dom.getComputedStyle.bind(dom),
  });
  dom.window.addEventListener("keydown", moveTabFocus, true);
});

afterAll(() => { dom.happyDOM.abort(); });

function mount(html: string) {
  dom.document.body.innerHTML = html;
  // Happy DOM does not lay out visible elements.
  for (const element of dom.document.body.querySelectorAll("*")) {
    element.getClientRects = () => [element.getBoundingClientRect()];
  }
}

function tab(shiftKey = false) {
  const event = new dom.KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
  dom.document.activeElement.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  return dom.document.activeElement.id;
}

test("a native dialog retains focus on Cancel after a pointer open", () => {
  mount('<button id="open">Delete playlist</button><dialog open><button id="cancel">Cancel</button></dialog>');
  const remove = installPointerCursor();
  try {
    const trigger = dom.document.getElementById("open")!;
    trigger.dispatchEvent(new dom.PointerEvent("pointerdown", { bubbles: true }));
    dom.document.getElementById("cancel")!.focus();
    expect(dom.document.activeElement.id).toBe("cancel");
  } finally {
    remove();
  }
});

test("Tab reaches sidebar buttons and skips closed playlist groups", () => {
  mount(`
    <input id="search">
    <div id="sidebarMain">
      <button id="home" aria-current="page">Home</button>
      <details><summary id="closed">Closed</summary><button id="hidden-playlist">Hidden</button></details>
      <details open><summary id="open">Playlists</summary><button id="playlist">Playlist</button>
        <button id="options">Options</button></details>
      <button id="invisible" style="visibility: hidden">Invisible</button>
      <button id="settings">Settings</button>
    </div>
    <button id="playback">Play</button>
  `);

  const order = ["search", "home", "closed", "open", "playlist", "options", "settings", "playback", "search"];
  expect(order.map(() => tab())).toEqual(order);
  expect(tab(true)).toBe("playback");
});

test("Tab reaches settings controls and wraps around a dialog's fields and actions", () => {
  mount(`
    <aside class="settingsSidebar">
      <button id="general" aria-current="page">General</button>
      <button id="outputs">Outputs</button>
    </aside>
    <main>
      <input id="toggle" type="checkbox" role="switch">
      <button id="preset">Choose preset</button>
      <div inert><button id="background">Background</button></div>
    </main>
    <dialog open><input id="name"><textarea id="description"></textarea><button id="save">Save</button></dialog>
  `);

  expect(tab()).toBe("general");
  expect(tab()).toBe("outputs");
  expect(tab()).toBe("toggle");
  expect(tab()).toBe("preset");
  dom.document.getElementById("name")!.focus();
  expect(tab(true)).toBe("save");
  expect(tab()).toBe("name");
  expect(tab()).toBe("description");
  expect(tab()).toBe("save");
  expect(tab()).toBe("name");
});

test("only the current Tab stop has the Tab focus indicator", () => {
  mount(`<button id="before">Before</button><input id="search"><button id="after">After</button>`);
  const before = dom.document.querySelector<HTMLButtonElement>("#before")!;
  const search = dom.document.querySelector<HTMLInputElement>("#search")!;
  before.focus();
  expect(before.hasAttribute("data-tab-focus")).toBe(false);

  expect(tab()).toBe("search");
  expect(search.hasAttribute("data-tab-focus")).toBe(true);

  expect(tab(true)).toBe("before");
  expect(search.hasAttribute("data-tab-focus")).toBe(false);
  expect(before.hasAttribute("data-tab-focus")).toBe(true);

  search.focus();
  expect(search.hasAttribute("data-tab-focus")).toBe(false);
  expect(before.hasAttribute("data-tab-focus")).toBe(false);
});

test("controls keep Space and Enter for activation while the seek slider allows playback shortcuts", () => {
  mount(`
    <div id="sidebarMain"><button id="playlist">Playlist</button></div>
    <aside class="settingsSidebar"><button id="outputs">Outputs</button></aside>
    <main><input id="toggle" type="checkbox"><button id="save">Save</button></main>
    <input id="progress" type="range">
  `);
  function triggersPlayback(id: string, key: string) {
    const event = new dom.KeyboardEvent("keydown", { key });
    dom.document.getElementById(id)!.dispatchEvent(event);
    return acceptsPlayPauseShortcut(event as unknown as KeyboardEvent);
  }

  expect(triggersPlayback("playlist", " ")).toBe(false);
  expect(triggersPlayback("outputs", "Enter")).toBe(false);
  expect(triggersPlayback("toggle", " ")).toBe(false);
  expect(triggersPlayback("save", " ")).toBe(false);
  expect(triggersPlayback("progress", " ")).toBe(true);
});
