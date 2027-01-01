import { afterAll, afterEach, beforeAll, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { QueueItem, Track } from "../src/types/music";
import { advanceQueue, removeQueueEntries, reorderQueue, restoreRemoved, undoReorder, withdrawQueued, type QueueState } from "../src/utils/queueNavigation";
import { announceShortcut } from "../src/utils/shortcuts";

const item = (name: string, entryId = 1): QueueItem => ({ track: { globalId: `tidal:${name}`, name } as Track, source: { kind: "library", id: "library", entryId }, shufflePackageId: null });
const queue = (...names: string[]): QueueState => ({ history: [], current: names.length ? item(names[0]) : null, upcoming: names.slice(1).map(name => item(name)) });
const names = (state: QueueState) => [state.current, ...state.upcoming].map(entry => entry?.track.name).join("");
const archive = (entry: QueueItem) => ({ ...entry, historyId: "h", playedAt: "" });
/** Removes queue positions the way the queue does, and gives back what an undo would do to a later state. */
function remove(state: QueueState, ids: number[]) {
  const all = [state.current!, ...state.upcoming];
  const removed = ids.map(id => ({ item: all[id - 1], after: all.length - id }));
  const result = removeQueueEntries(state, new Set(ids));
  return { state: result.state, undo: (later: QueueState) => restoreRemoved(later, removed, result.currentRemoved) };
}

test("undoing an add takes out only the copies it added, from the end it added them at", () => {
  expect(names(withdrawQueued(queue("a", "x", "b", "x"), [item("x")], false))).toBe("axb");
  expect(names(withdrawQueued(queue("a", "x", "b", "x"), [item("x")], true))).toBe("abx");
  expect(names(withdrawQueued(queue("a", "x", "y", "b"), [item("x"), item("y")], true))).toBe("ab");
  // One of them is already playing, and another device queued something meanwhile: both stay.
  expect(names(withdrawQueued(queue("x", "y", "b", "new"), [item("x"), item("y")], true))).toBe("xbnew");
  const untouched = queue("a", "b");
  expect(withdrawQueued(untouched, [item("x")], false)).toBe(untouched);
});

test("undoing a removal puts songs back where they were, also after the queue has moved on", () => {
  const scattered = remove(queue(..."abcdef"), [2, 4, 5]);
  expect(names(scattered.state)).toBe("acf");
  expect(names(scattered.undo(scattered.state))).toBe("abcdef");
  expect(names(scattered.undo(advanceQueue(scattered.state, archive).state))).toBe("cbdef");
});

test("undoing the removal of the current song makes it current again", () => {
  for (const ids of [[1], [1, 2], [1, 3], [1, 2, 3]]) {
    const { state, undo } = remove(queue(..."abc"), ids);
    expect(names(undo(state))).toBe("abc");
  }
});

test("undoing a reorder puts songs back in order, also after the queue has moved on", () => {
  const before = queue(..."abcd");
  const after = reorderQueue(before, [], [4, 2, 3].map(queueId => ({ queueId })), archive);
  const undo = (state: QueueState) => undoReorder(state, { before, after });
  expect(names(after)).toBe("adbc");
  expect(names(undo(after))).toBe("abcd");
  // The moved song has started: it stays played, and the rest follows in the old order.
  const playing = undo(advanceQueue(after, archive).state);
  expect(names(playing)).toBe("dbc");
  expect(playing.history.map(entry => entry.track.name)).toEqual(["a"]);
  // Songs queued since stay, at the end; a different queue isn't touched.
  expect(names(undo({ ...after, upcoming: [...after.upcoming, item("x")] }))).toBe("abcdx");
  const other = queue("z", "d", "b", "c");
  expect(undo(other)).toBe(other);
  const changed = queue("a", "b", "c");
  expect(undo(changed)).toBe(changed);
});

test("undoing a move across the current song returns it to the played ones", () => {
  const before: QueueState = { ...queue(..."cde"), history: ["a", "b"].map(name => ({ ...archive(item(name)), historyId: name })) };
  const after = reorderQueue(before, [{ historyId: "a" }], [{ historyId: "b" }, { queueId: 2 }, { queueId: 3 }], archive);
  expect(names(after)).toBe("cbde");
  const undone = undoReorder(after, { before, after });
  expect(names(undone)).toBe("cde");
  expect(undone.history.map(entry => entry.track.name)).toEqual(["a", "b"]);
});

const dom = new Window({ url: "http://localhost/" });
let root: Root;
beforeAll(() => Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, Element: dom.Element, HTMLElement: dom.HTMLElement,
  CustomEvent: dom.CustomEvent, localStorage: dom.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
}));
afterEach(async () => { await act(async () => root?.unmount()); jest.useRealTimers(); });
afterAll(() => dom.happyDOM.abort());

async function mount() {
  const { ShortcutToast } = await import("../src/components/ShortcutToast");
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(<ShortcutToast />));
  return { host, text: () => host.querySelector(".shortcutToastText")?.textContent, button: () => host.querySelector("button") };
}
const press = (target: { dispatchEvent: (event: never) => unknown } = window) => act(async () => {
  target.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true }) as never);
});

test("only a notice with an undo offers one, by button or Ctrl+Z, once", async () => {
  const toast = await mount();
  let undone = 0;
  await act(async () => announceShortcut("Nothing is playing"));
  expect(toast.button()).toBeNull();
  await press();
  await act(async () => announceShortcut("Added", () => { undone += 1; }));
  await act(async () => toast.button()!.click());
  expect([undone, toast.text(), toast.button()]).toEqual([1, "Undone", null]);
  await press();
  expect(undone).toBe(1);

  await act(async () => announceShortcut("Added", () => { undone += 1; }));
  const input = document.createElement("input"); document.body.append(input);
  await press(input as never);
  expect(undone).toBe(1);
  await press();
  expect([undone, toast.text()]).toEqual([2, "Undone"]);
});

test("an undo that changes nothing or fails says so", async () => {
  const toast = await mount();
  for (const undo of [() => false, () => Promise.reject(new Error("offline"))]) {
    await act(async () => announceShortcut("Added", undo));
    await act(async () => toast.button()!.click());
    expect(toast.text()).toBe("Couldn’t undo");
  }
});

test("a notice with an undo stays longer, and as long as it is focused", async () => {
  jest.useFakeTimers();
  const toast = await mount();
  const wait = (milliseconds: number) => act(async () => { jest.advanceTimersByTime(milliseconds); });
  await act(async () => announceShortcut("Plain"));
  const leaving = () => toast.host.querySelector("[data-leaving]") !== null;
  await wait(1200);
  expect(leaving()).toBe(false);
  await wait(100);
  expect([toast.text(), leaving()]).toEqual(["Plain", true]);
  await wait(200);
  expect(toast.text()).toBeUndefined();
  await act(async () => announceShortcut("Added", () => {}));
  await wait(5000);
  await act(async () => toast.button()!.dispatchEvent(new dom.FocusEvent("focusin", { bubbles: true }) as never));
  await wait(20000);
  expect(toast.text()).toBe("Added");
  await act(async () => toast.button()!.dispatchEvent(new dom.FocusEvent("focusout", { bubbles: true }) as never));
  await wait(1500);
  expect(toast.text()).toBeUndefined();
});
