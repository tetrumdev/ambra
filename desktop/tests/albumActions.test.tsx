import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { AlbumActions } from "../src/components/AlbumActions";
import { CardMenuProvider, useCardMenu } from "../src/components/CardMenu";
import type { EntityAction } from "../src/components/EntityView";
import { TrackCollectionMenu, type PlaylistMenuOptions } from "../src/components/TrackCollectionMenu";
import type { Track } from "../src/types/music";

const dom = new Window({ url: "http://localhost/" });
const originalFetch = globalThis.fetch;
beforeAll(() => {
  Object.assign(globalThis, {
    window: dom, document: dom.document, navigator: dom.navigator, HTMLElement: dom.HTMLElement,
    getComputedStyle: dom.getComputedStyle.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class { observe() {} disconnect() {} },
  });
  globalThis.fetch = (() => Promise.resolve(Response.json({ tidal: true, qobuz: true, spotify: true }))) as typeof fetch;
});
afterAll(() => { globalThis.fetch = originalFetch; dom.happyDOM.abort(); });

const song = (id: string) => ({ globalId: `qobuz:${id}`, provider: "qobuz", providerTrackId: id }) as Track;

test("the album menu queues, plays next and saves the whole album", async () => {
  const tracks = [song("1"), song("2"), song("3")];
  const actions: [EntityAction, string[]][] = [];
  const saved: string[][] = [];
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<AlbumActions title="Album" tracks={tracks} savedTrackIds={new Set([tracks[0].globalId])}
    onAction={(action, list) => actions.push([action, list.map(track => track.globalId)])}
    onAddTracks={list => saved.push(list.map(track => track.globalId))} />));
  const choose = async (label: string) => {
    await act(async () => host.querySelector<HTMLButtonElement>(".libraryMoreBtn")!.click());
    const item = [...document.querySelectorAll<HTMLButtonElement>(".menuItem")].find(button => button.textContent?.includes(label));
    expect(item, label).toBeDefined();
    await act(async () => item!.click());
  };
  await choose("Add to Queue");
  await choose("Play Next");
  await choose("Add to Library");
  const ids = tracks.map(track => track.globalId);
  expect(actions).toEqual([["queue", ids], ["nextAll", ids]]);
  expect(saved).toEqual([ids.slice(1)]);
  await act(async () => root.unmount());
});

test("an album card's menu says it queues the album", async () => {
  function Card() {
    const openCardMenu = useCardMenu();
    return <div className="card" onContextMenu={event => openCardMenu(event, { kind: "album", album: { id: "local:a", provider: "local", title: "A", artist: "B", imageUrl: null } })} />;
  }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<CardMenuProvider knownTracks={[]} savedTrackIds={new Set()} onAction={() => {}} onAddTracks={() => {}} onOpenEntity={() => {}}><Card /></CardMenuProvider>));
  await act(async () => { host.querySelector(".card")!.dispatchEvent(new dom.MouseEvent("contextmenu", { bubbles: true, cancelable: true }) as unknown as MouseEvent); });
  const labels = [...document.querySelectorAll(".menuItem")].map(item => item.textContent?.trim());
  expect(labels).toEqual(expect.arrayContaining(["Add Album to Queue", "Play Album Next"]));
  await act(async () => root.unmount());
});

test("the album menu adds the whole album to a playlist", async () => {
  const tracks = [song("1"), song("2")];
  const added: [string, string[]][] = [];
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const playlistOptions: PlaylistMenuOptions = {
    playlists: [{ id: "added", name: "Saved", trackIds: tracks.map(track => track.globalId) }, { id: "mix", name: "Mix", trackIds: [] }],
    groups: { ambra: true, spotify: true, qobuz: true, tidal: true },
    onToggleGroup: () => {},
    onAdd: () => false, onCreate: () => false, onCreateWithTracks: () => false,
    onAddTracks: (id: string, list: Track[]) => { added.push([id, list.map(track => track.globalId)]); return true; },
  };
  await act(async () => root.render(<AlbumActions title="Album" tracks={tracks} savedTrackIds={new Set()}
    onAction={() => {}} onAddTracks={() => {}} playlistOptions={playlistOptions} />));
  await act(async () => host.querySelector<HTMLButtonElement>(".libraryMoreBtn")!.click());
  const menuItem = (label: string) => [...document.querySelectorAll<HTMLButtonElement>(".menuItem")].find(button => button.textContent?.includes(label))!;
  const press = async (key: string) => {
    await act(async () => {
      document.activeElement!.dispatchEvent(new dom.KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true }) as unknown as KeyboardEvent);
    });
  };
  await press("End");
  expect(document.activeElement === menuItem("Manage Downloads")).toBe(true);
  await press("ArrowUp");
  expect(document.activeElement === menuItem("Add to Playlist")).toBe(true);
  await press("ArrowRight");
  expect(document.activeElement?.tagName).toBe("SUMMARY");
  expect(menuItem("Saved").disabled).toBe(true);
  await press("ArrowDown");
  expect(document.activeElement === menuItem("Mix")).toBe(true);
  await press("ArrowLeft");
  expect(document.activeElement === menuItem("Add to Playlist")).toBe(true);
  await act(async () => menuItem("Add to Playlist").click());
  await act(async () => menuItem("Mix").click());
  expect(added).toEqual([["mix", tracks.map(track => track.globalId)]]);
  await act(async () => root.unmount());
});

test("song menus put playlist and download actions before details and removals", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const noop = () => {};
  await act(async () => root.render(<TrackCollectionMenu trackId="local:song" xPos={20} yPos={20}
    onClose={noop} playlistOptions={{
      playlists: [], groups: { ambra: true, spotify: true, qobuz: true, tidal: true },
      onToggleGroup: noop, onAdd: () => false, onCreate: () => false,
      onAddTracks: () => false, onCreateWithTracks: () => false,
    }}
    actions={[
      { label: "Remove from Playlist", group: "remove", icon: "/delete.svg", onSelect: noop },
      { label: "Versions", group: "details", icon: "/versions.svg", onSelect: noop },
      { label: "Credits", group: "details", icon: "/credits.svg", onSelect: noop },
      { label: "Download", group: "download", icon: "/download.svg", onSelect: noop },
      { label: "Remove from Server Downloads", group: "remove", icon: "/delete.svg", onSelect: noop },
    ]} />));
  expect([...host.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)).toEqual([
    "Add to Playlist", "Download", "Versions", "Credits", "Remove from Playlist", "Remove from Server Downloads",
  ]);
  await act(async () => root.unmount());
  host.remove();
});

test("an open submenu gives way at once, unless the pointer is heading for it", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const submenu = [{ label: "Play Next", icon: "/play-next.svg" }];
  await act(async () => root.render(<TrackCollectionMenu trackId="" xPos={0} yPos={0} onClose={() => {}} actions={[
    { label: "First", icon: "/shuffle.svg", submenu }, { label: "Second", icon: "/shuffle.svg", submenu }, { label: "Plain", icon: "/shuffle.svg" },
  ]} />));
  const open = () => document.querySelector(".menuFlyout")?.getAttribute("aria-label");
  const move = (label: string, clientX: number, clientY: number) => act(async () => {
    [...host.querySelectorAll(".menuItem")].find(item => item.textContent === label)!
      .dispatchEvent(new dom.MouseEvent("pointermove", { bubbles: true, clientX, clientY }) as unknown as MouseEvent);
  });
  const rest = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
  const placeFlyout = () => { document.querySelector(".menuFlyout")!.getBoundingClientRect = () => new dom.DOMRect(200, 0, 200, 200) as unknown as DOMRect; };
  await move("First", 50, 10);
  await rest();
  expect(open()).toBe("First");
  placeFlyout();
  await move("Second", 50, 40);
  expect(open()).toBe("Second");
  placeFlyout();
  // Across Plain toward the submenu, which stays until the pointer stops short of it.
  await move("Plain", 80, 60);
  expect(open()).toBe("Second");
  await rest();
  expect(open()).toBeUndefined();
  await act(async () => root.unmount());
});

test("a menu item with a submenu opens it beside the menu, at rest or on a click, and closes it from the arrow keys", async () => {
  const chosen: string[] = [];
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<TrackCollectionMenu trackId="" xPos={0} yPos={0} onClose={() => chosen.push("closed")} actions={[
    { label: "Shuffle and…", icon: "/shuffle.svg", submenu: [
      { label: "Play Next", icon: "/play-next.svg", onSelect: () => chosen.push("next") },
      { label: "Add to Queue", icon: "/add-to-queue.svg", onSelect: () => chosen.push("queue") },
    ] },
  ]} />));
  const item = (label: string) => [...document.querySelectorAll<HTMLButtonElement>(".menuFlyout .menuItem")].find(button => button.textContent?.includes(label));
  await act(async () => document.querySelector<HTMLButtonElement>('[data-submenu="Shuffle and…"]')!.click());
  expect(document.activeElement === item("Play Next")).toBe(true);
  // The menu itself stays where it was.
  expect(document.querySelectorAll("#trackCollectionMenu .menuItem")).toHaveLength(1);
  await act(async () => { document.activeElement!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }) as unknown as KeyboardEvent); });
  expect(item("Play Next")).toBeUndefined();
  await act(async () => {
    document.querySelector('[data-submenu="Shuffle and…"]')!.dispatchEvent(new dom.MouseEvent("pointermove", { bubbles: true }) as unknown as MouseEvent);
    await new Promise(resolve => setTimeout(resolve, 150));
  });
  await act(async () => item("Add to Queue")!.click());
  expect(chosen).toEqual(["queue", "closed"]);
  await act(async () => root.unmount());
});
