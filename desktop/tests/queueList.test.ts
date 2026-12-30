import { expect, test } from "bun:test";
import { queueArrangement, queueDropRules, queueListEntries } from "../src/hooks/useQueueList";
import type { QueueHistoryEntry, QueueItem, Track } from "../src/types/music";
import { reorderQueue } from "../src/utils/queueNavigation";

const track = (name: string) => ({ globalId: name, name }) as unknown as Track;
const item = (name: string): QueueItem => ({ track: track(name), source: { kind: "library", id: "library", entryId: 1 }, shufflePackageId: null });
const played = (name: string, historyId = name): QueueHistoryEntry => ({ ...item(name), historyId, playedAt: "" });
const queue = (history: string[], current: string, upcoming: string[]) => ({
  history: history.map((name, index) => played(name, `${name}${index}`)), current: item(current), upcoming: upcoming.map(item),
});
const names = (items: QueueItem[]) => items.map(entry => entry.track.globalId);

/** Drops the row at `from` onto the row at `to`, as the list does. */
function drop(state: ReturnType<typeof queue>, recent: string[], from: number, to: number) {
  const entries = queueListEntries(state.history, state.current, state.upcoming.map((entry, index) => ({ ...entry, queueId: index + 2 })), recent.map(track));
  const ids = entries.map(entry => entry.id);
  const rules = queueDropRules(entries);
  const target = rules.resolve(ids[from], { trackId: ids[to], position: to > from ? "after" : "before" });
  if (!target) return null;
  const order = rules.move(ids, ids[from], target);
  const { history, upcoming } = queueArrangement(order.map(id => entries.find(entry => entry.id === id)!));
  const next = reorderQueue(state, history, upcoming, entry => ({ ...entry, historyId: "new", playedAt: "" }));
  return [names(next.history), names(next.upcoming)];
}

test("songs cross the current one in either direction", () => {
  const state = queue(["a", "b"], "now", ["x", "y"]);
  expect(drop(state, [], 0, 3)).toEqual([["b"], ["x", "a", "y"]]);
  expect(drop(state, [], 4, 1)).toEqual([["a", "y", "b"], ["x"]]);
  expect(drop(state, [], 1, 2)).toEqual([["a"], ["b", "x", "y"]]);
});

test("a song from listening history can be queued, but the history keeps its own order", () => {
  const state = queue(["a"], "now", ["x"]);
  // Rows: old, older plays; a; now; x.
  expect(drop(state, ["old", "older"], 0, 4)).toEqual([["a"], ["x", "old"]]);
  expect(drop(state, ["old", "older"], 0, 1)).toBeNull();
  expect(drop(state, ["old", "older"], 4, 0)).toEqual([["x", "a"], []]);
});

test("moving on to the next song keeps every row, repeats included", () => {
  const ids = (state: ReturnType<typeof queue>) => queueListEntries(state.history, state.current, state.upcoming.map((entry, index) => ({ ...entry, queueId: index + 2 })))
    .map(entry => entry.id);
  expect(ids(queue(["a", "b"], "a", ["b", "c"]))).toEqual(ids(queue(["a", "b", "a"], "b", ["c"])));
});
