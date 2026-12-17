import type {
  GlobalTrackId,
  LibraryTrack,
  QueueContext,
  QueueItem,
  Track,
} from "../types/music";
import { isTrackAvailable } from "../hooks/useServiceAvailability";

export function libraryQueueContext(tracks: LibraryTrack[]): QueueContext {
  return {
    source: { kind: "library", id: "library" },
    entries: tracks.filter(track => isTrackAvailable(track)).map((track) => ({
      track,
      source: {
        kind: "library",
        id: "library",
        entryId: track.libraryId,
      },
      shufflePackageId: null,
    })),
  };
}

export function searchQueueContext(tracks: Track[], id: string, selectedTrack?: Track): QueueContext {
  // An open result menu can outlive a provider merge. Keep its exact selection
  // actionable even if another edition now represents the recording on screen.
  const selectedTracks = selectedTrack
    ? tracks.some(track => track.globalId === selectedTrack.globalId)
      ? tracks.map(track => track.globalId === selectedTrack.globalId ? selectedTrack : track)
      : [...tracks, selectedTrack]
    : tracks;
  return collectionQueueContext(selectedTracks, { kind: "search", id });
}

/** `packages` bind songs that shuffle as one, keyed by the collection and each package's first song. */
export function collectionQueueContext(
  tracks: Track[],
  source: QueueContext["source"],
  packages: GlobalTrackId[][] = [],
): QueueContext {
  const packageOf = new Map(packages.flatMap((pack) => pack.map((id) => [id, `${source.id}:${pack[0]}`] as const)));
  return {
    source,
    entries: tracks.filter(track => isTrackAvailable(track)).map((track, index) => ({
      track,
      source: {
        ...source,
        entryId: index + 1,
      },
      shufflePackageId: packageOf.get(track.globalId) ?? null,
    })),
  };
}

export function contextEntry(
  context: QueueContext,
  trackId: GlobalTrackId,
) {
  return context.entries.find((entry) => entry.track.globalId === trackId);
}

export function contextEntriesFrom(
  context: QueueContext,
  trackId: GlobalTrackId,
) {
  const startIndex = context.entries.findIndex(
    (entry) => entry.track.globalId === trackId,
  );
  return startIndex < 0 ? [] : context.entries.slice(startIndex);
}

export function secureRandom(): number {
  const cryptoObj =
    typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (!cryptoObj?.getRandomValues) return Math.random();
  const buffer = new Uint32Array(2);
  cryptoObj.getRandomValues(buffer);
  const hi = buffer[0] >>> 11;
  const lo = buffer[1];
  return (hi * 0x100000000 + lo) / 0x20000000000000;
}

export function secureRandomInt(bound: number): number {
  if (!Number.isInteger(bound) || bound <= 0) {
    throw new RangeError("bound must be a positive integer");
  }
  if (bound === 1) return 0;
  const cryptoObj =
    typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (!cryptoObj?.getRandomValues) {
    return Math.floor(Math.random() * bound);
  }
  const range = 0x100000000;
  const limit = Math.floor(range / bound) * bound;
  const buffer = new Uint32Array(1);
  let value: number;
  do {
    cryptoObj.getRandomValues(buffer);
    value = buffer[0];
  } while (value >= limit);
  return value % bound;
}

export function shuffledContextEntries<Entry extends QueueItem>(
  entries: Entry[],
  random: () => number = secureRandom,
) {
  const units: Entry[][] = [];
  const packages = new Map<string, Entry[]>();

  for (const entry of entries) {
    const packageId = entry.shufflePackageId;
    if (packageId === null) {
      units.push([entry]);
      continue;
    }

    const existingPackage = packages.get(packageId);
    if (existingPackage) {
      existingPackage.push(entry);
      continue;
    }

    const newPackage = [entry];
    packages.set(packageId, newPackage);
    units.push(newPackage);
  }

  for (let index = units.length - 1; index > 0; index -= 1) {
    const swapIndex =
      random === secureRandom
        ? secureRandomInt(index + 1)
        : Math.floor(random() * (index + 1));
    [units[index], units[swapIndex]] = [units[swapIndex], units[index]];
  }

  return units.flat();
}
