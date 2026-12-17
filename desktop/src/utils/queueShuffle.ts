import type { QueueItem } from "../types/music";
import { secureRandom, shuffledContextEntries } from "./queueModel";
import type { QueueState } from "./queueNavigation";

function clearOrder<Entry extends QueueItem>(entry: Entry): Entry {
  if (entry.shuffleOrder === undefined) return entry;
  const item = { ...entry };
  delete item.shuffleOrder;
  return item;
}

/** Keep one set of random draws across optimistic application and server retries. */
export function changeQueueShuffle(enabled: boolean, reshuffle: boolean) {
  const draws: number[] = [];
  return (state: QueueState): QueueState => {
    if (!state.current) return state;
    if (!enabled) {
      if (!state.shuffleActive) return state;
      const ordered = state.upcoming.filter(entry => entry.shuffleOrder !== undefined)
        .sort((a, b) => a.shuffleOrder! - b.shuffleOrder!);
      let index = 0;
      return {
        history: state.history.map(clearOrder),
        current: clearOrder(state.current),
        // Leave songs added while shuffled in their current slots.
        upcoming: state.upcoming.map(entry => entry.shuffleOrder === undefined ? entry : clearOrder(ordered[index++])),
      };
    }
    if (state.upcoming.length < 2 || (state.shuffleActive && !reshuffle)) return state;

    const upcoming = state.shuffleActive ? state.upcoming : state.upcoming.map((entry, index) => ({ ...entry, shuffleOrder: index + 1 }));
    let draw = 0;
    let shuffled = shuffledContextEntries(upcoming, () => draws[draw++] ??= secureRandom());
    if (shuffled.every((entry, index) => entry === upcoming[index])) {
      const firstPackage = shuffled[0].shufflePackageId;
      const boundary = firstPackage === null ? 1 : shuffled.findIndex(entry => entry.shufflePackageId !== firstPackage);
      if (boundary > 0) shuffled = shuffled.slice(boundary).concat(shuffled.slice(0, boundary));
    }
    return {
      shuffleActive: true,
      history: state.shuffleActive ? state.history : state.history.map(clearOrder),
      current: state.shuffleActive ? state.current : { ...state.current, shuffleOrder: 0 },
      upcoming: shuffled,
    };
  };
}
