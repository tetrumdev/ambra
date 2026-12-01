import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { acceptsPlayPauseShortcut, moveTabFocus } from "../src/utils/keyboard";

const dom = new Window();

beforeAll(() => {
  Object.assign(globalThis, {
    document: dom.document,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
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

  const order = ["search", "home", "closed", "open", "playlist", "options", "settings", "search"];
  expect(order.map(() => tab())).toEqual(order);
  expect(tab(true)).toBe("settings");
});

test("Tab reaches settings tabs and stays within a focused dialog", () => {
  mount(`
    <aside class="settingsSidebar">
      <button id="general" aria-current="page">General</button>
      <button id="outputs">Outputs</button>
    </aside>
    <dialog open><input id="name"><textarea id="description"></textarea></dialog>
  `);

  expect(tab()).toBe("general");
  expect(tab()).toBe("outputs");
  dom.document.getElementById("name")!.focus();
  expect(tab()).toBe("description");
  expect(tab()).toBe("name");
});

test("sidebar controls keep Space and Enter for native activation", () => {
  mount(`
    <div id="sidebarMain"><button id="playlist">Playlist</button></div>
    <aside class="settingsSidebar"><button id="outputs">Outputs</button></aside>
    <input id="progress" type="range">
  `);
  function triggersPlayback(id: string, key: string) {
    const event = new dom.KeyboardEvent("keydown", { key });
    dom.document.getElementById(id)!.dispatchEvent(event);
    return acceptsPlayPauseShortcut(event as unknown as KeyboardEvent);
  }

  expect(triggersPlayback("playlist", " ")).toBe(false);
  expect(triggersPlayback("outputs", "Enter")).toBe(false);
  expect(triggersPlayback("progress", " ")).toBe(true);
});
