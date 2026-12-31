import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import type { SettingsTab } from "../src/components/SettingsSidebar";
import type { Track } from "../src/types/music";

const dom = new Window({ url: "http://localhost/" });
// Before React loads: it checks for a DOM then, and types into fields differently without one.
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, Element: dom.Element, HTMLElement: dom.HTMLElement, Node: dom.Node,
  HTMLInputElement: dom.HTMLInputElement, KeyboardEvent: dom.KeyboardEvent, MutationObserver: dom.MutationObserver,
  getComputedStyle: dom.getComputedStyle.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
});
const { createRoot } = await import("react-dom/client");
const { PageElementFilter } = await import("../src/components/PageElementFilter");
const { SettingRow } = await import("../src/components/settings/SettingsControls");
const { SettingsSidebar } = await import("../src/components/SettingsSidebar");
const { PageFilterProvider } = await import("../src/hooks/usePageFilter");
const { useRangeSelection } = await import("../src/hooks/useRangeSelection");
const { restoredOrder } = await import("../src/utils/playlists");
const { findSongs, songAmong } = await import("../src/utils/sidebarSearch");
let root: Root;
let host: HTMLElement;
afterEach(async () => { await act(async () => root?.unmount()); host?.remove(); });
afterAll(() => dom.happyDOM.abort());

async function render(node: React.ReactNode) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(node));
}
const settle = () => act(async () => { await new Promise(done => setTimeout(done, 5)); });
const press = (code: string, init: object = {}, target: { dispatchEvent: (event: never) => unknown } = dom) => act(async () => {
  target.dispatchEvent(new dom.KeyboardEvent("keydown", { code, key: code, bubbles: true, cancelable: true, ...init }) as never);
  await new Promise(done => setTimeout(done, 5));
});

const song = (id: string, name: string, artist: string) => ({ globalId: id, name, artist, artists: [{ name: artist }] }) as Track;

test("a playlist is found by a song or artist of exactly the name searched, the closest first", () => {
  const tracks = [
    song("a", "Shot by Both Sides", "Magazine"), song("b", "Magazine", "Someone"), song("c", "Both Shot Sides By", "Other"),
    song("d", "Don’t", "Ed"), song("e", "Vertigo", "U2"), song("f", "Up", "U2 Tribute"),
  ];
  const found = (query: string, ids = tracks.map(track => track.globalId)) => {
    const match = songAmong(ids, findSongs(query, tracks));
    return match && [match.track.globalId, match.others];
  };
  expect(found("shot by both sides")).toEqual(["a", 0]);
  expect(found("Shot  by bo")).toEqual(["a", 0]);
  expect(found("magazine")).toEqual(["b", 1]);
  expect(found("magazine", ["c", "a"])).toEqual(["a", 0]);
  expect(found("hot by")).toBeNull();
  expect(found("don't")).toEqual(["d", 0]);
  // Two letters only find a whole name.
  expect(found("u2")).toEqual(["e", 0]);
  expect(found("sh")).toBeNull();
  expect(found("")).toBeNull();
});

test("undoing a removal puts songs back in place, among songs added since", () => {
  expect(restoredOrder(["b", "d"], ["a", "b", "c", "d"], ["a", "c"])).toEqual(["a", "b", "c", "d"]);
  expect(restoredOrder(["a", "new"], ["a", "b", "c"], ["b", "c"])).toEqual(["a", "b", "c", "new"]);
  expect(restoredOrder(["d"], ["a", "b", "c", "d"], ["c"])).toEqual(["c", "d"]);
});

function Settings({ tab, late = false }: { tab: SettingsTab; late?: boolean }) {
  return <div className="settingsView">
    <section id="settings-panel-general" hidden={tab !== "general"}>
      <div className="settingsGroup"><h2>Sound</h2>
        <SettingRow label="Volume normalization" help="Evens out loudness between songs." keywords="ReplayGain"><input /></SettingRow>
        <SettingRow label="Target loudness"><input /></SettingRow>
      </div>
      <div className="settingsGroup"><h2>Library stats</h2><SettingRow label="Include playlists"><input /></SettingRow></div>
    </section>
    <section id="settings-panel-server" hidden={tab !== "server"}>
      <div className="settingsGroup"><h2>Other servers</h2><button className="uiButton">Add a server</button></div>
      <div className="settingsGroup"><h2>Friends</h2><SettingRow label="Listen along" hint="Their server sends an invite you add here."><input /></SettingRow></div>
    </section>
    <section id="settings-panel-configuration" hidden={tab !== "configuration"}>
      {late && <div className="settingsGroup"><SettingRow label="Listen address"><input /></SettingRow></div>}
    </section>
  </div>;
}

test("the sidebar shortcut searches every setting, and opening one highlights it", async () => {
  let tab: SettingsTab = "general";
  const view = (late = false) => <><SettingsSidebar tab={tab} onSelect={next => { tab = next; }} onClose={() => {}} /><Settings tab={tab} late={late} /></>;
  await render(view());
  const type = async (text: string) => {
    if (!host.querySelector(".sidebarFilterInput")) await press("KeyK", { ctrlKey: true });
    const input = host.querySelector<HTMLInputElement>(".sidebarFilterInput")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new dom.Event("input", { bubbles: true }) as never);
    });
  };
  const results = () => [...host.querySelectorAll(".settingsSidebar .sidebarBtn")].map(button => button.textContent);
  const revealed = () => [...host.querySelectorAll("[data-revealed]")].map(element => element.textContent);

  await type("add server");
  expect(results()).toEqual(["ConnectionAdd a server"]);
  await act(async () => host.querySelector<HTMLButtonElement>("#settings-tab-server")!.click());
  expect(tab as string).toBe("server");
  await act(async () => root.render(view()));
  await settle();
  expect(revealed()).toEqual(["Add a server"]);
  await act(async () => { dom.dispatchEvent(new dom.Event("wheel")); });
  expect(revealed()).toEqual([]);

  // By its explanation, shown in context, and by another name for it.
  await type("evens");
  expect(results()).toEqual(["GeneralVolume normalization: Evens out loudness between songs."]);
  await type("replaygain");
  expect(results()).toEqual(["GeneralVolume normalization"]);
  await type("zzz");
  expect(results()).toEqual([]);
  expect(host.textContent).toContain("No matching settings");

  // One its page only shows once open is found, then highlighted when it arrives.
  await type("listen address");
  expect(results()).toEqual(["ConfigurationListen address"]);
  await press("Enter", { key: "Enter" }, host.querySelector(".sidebarFilterInput")! as never);
  expect(tab as string).toBe("configuration");
  await act(async () => root.render(view()));
  await settle();
  expect(revealed()).toEqual([]);
  await act(async () => root.render(view(true)));
  await settle();
  expect(revealed()).toHaveLength(1);
});

test("the page filter hides the settings that don't match, and brings them back", async () => {
  const page = (query: string) => <PageFilterProvider query={query}><Settings tab="general" /><Filter /></PageFilterProvider>;
  function Filter() { return <PageElementFilter page={host.querySelector<HTMLElement>(".settingsView")} />; }
  await render(page(""));
  const shown = () => [...host.querySelectorAll("#settings-panel-general .settingRow")].filter(row => !row.closest("[data-filtered-out]")).map(row => row.textContent);
  await act(async () => root.render(page("loudness")));
  expect(shown()).toHaveLength(2);
  await act(async () => root.render(page("target")));
  expect(shown()).toEqual(["Target loudness"]);
  // A heading keeps its whole group.
  await act(async () => root.render(page("sound")));
  expect(shown()).toHaveLength(2);
  await act(async () => root.render(page("")));
  expect(shown()).toHaveLength(3);
});

test("Delete removes the selected songs, but not while typing or with the list out of sight", async () => {
  const deleted: string[][] = [];
  let inSight = true;
  let selection!: ReturnType<typeof useRangeSelection>;
  function List() {
    selection = useRangeSelection(["a", "b", "c"], ids => { if (inSight) deleted.push([...ids]); return inSight; });
    return <input />;
  }
  await render(<List />);
  await press("Delete");
  expect(deleted).toEqual([]);
  await act(async () => { selection.toggle("a"); selection.toggle("b"); });
  await press("Delete", {}, host.querySelector("input")! as never);
  inSight = false;
  await press("Delete");
  expect(deleted).toEqual([]);
  inSight = true;
  await press("Delete");
  expect(deleted).toEqual([["a", "b"]]);
});
