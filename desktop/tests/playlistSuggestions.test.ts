import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { PlaylistSuggestions, suggestionSeeds, suggestionsFor, type SuggestionPage } from "../src/utils/playlistSuggestions";
import type { Track } from "../src/types/music";

const track = (id: string) => ({ globalId: id, name: `Song ${id}`, artist: `Artist ${id}` }) as Track;
const range = (from: number, count: number) => Array.from({ length: count }, (_, index) => track(String(from + index)));
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const ids = (suggestions: PlaylistSuggestions) => suggestions.snapshot().shown.map(({ globalId }) => globalId).join(" ");

function setup(page: (page: number) => SuggestionPage<Track> | Promise<SuggestionPage<Track>>) {
  const asked: number[] = [];
  const suggestions = new PlaylistSuggestions(async (_, number) => { asked.push(number); return page(number); });
  return { suggestions, asked };
}

test("a refresh shows songs already standing by, and tops them up behind", async () => {
  const { suggestions, asked } = setup(page => ({ songs: range(page * 16, 16), more: true }));
  suggestions.start();
  expect(suggestions.snapshot().loading).toBe(true);
  await settle();
  expect(ids(suggestions)).toBe("0 1 2 3 4");
  expect(suggestions.snapshot().loading).toBe(false);
  expect(asked).toEqual([0]);
  suggestions.refresh();
  expect(ids(suggestions)).toBe("5 6 7 8 9"); // at once
  await settle();
  expect(asked).toEqual([0, 1]);
});

test("a song that joins the playlist gives its place to the next one, and never comes back", async () => {
  const { suggestions } = setup(() => ({ songs: range(0, 8), more: true }));
  suggestions.start();
  await settle();
  suggestions.update([track("1"), track("6")]);
  expect(ids(suggestions)).toBe("0 5 2 3 4");
  suggestions.take("0");
  expect(ids(suggestions)).toBe("7 5 2 3 4");
});

test("once every song has been shown it goes around again", async () => {
  const { suggestions } = setup(() => ({ songs: range(0, 7), more: false }));
  suggestions.start();
  await settle();
  suggestions.refresh();
  expect(ids(suggestions)).toBe("5 6");
  suggestions.refresh();
  await settle();
  expect(ids(suggestions)).toBe("0 1 2 3 4");
});

test("a failure keeps what is shown, and the next refresh asks again", async () => {
  let fail = false;
  const { suggestions } = setup(page => { if (fail) throw new Error("offline"); return { songs: range(page * 5, 5), more: true }; });
  suggestions.start();
  await settle();
  suggestions.refresh();
  suggestions.refresh();
  fail = true;
  await settle();
  const before = ids(suggestions);
  suggestions.refresh(); suggestions.refresh(); suggestions.refresh();
  await settle();
  expect(suggestions.snapshot()).toMatchObject({ error: true, loading: false });
  expect(suggestions.snapshot().shown.length).toBeGreaterThan(0);
  fail = false;
  suggestions.refresh();
  await settle();
  expect(suggestions.snapshot().error).toBe(false);
  expect(ids(suggestions)).not.toBe(before);
});

test("nothing found stops asking", async () => {
  const { suggestions, asked } = setup(() => ({ songs: [], more: true }));
  suggestions.start();
  await settle();
  expect(asked).toEqual([0, 1]);
  expect(suggestions.snapshot()).toEqual({ shown: [], loading: false, error: false });
});

test("a long playlist sends an even spread of its songs", () => {
  const seeds = suggestionSeeds(range(0, 1000));
  expect(seeds.length).toBe(250);
  expect(seeds.at(-1)!.globalId).toBe("996");
});

test("suggestions come back in the next session without loading, and refresh from there", async () => {
  Object.assign(globalThis, { localStorage: new Window({ url: "http://localhost" }).localStorage });
  const songs = (from: number) => range(from, 16).map(song => ({
    ...song, provider: "qobuz", providerTrackId: song.globalId, playbackKind: "direct", audio: "", cover: "", album: "Album", artists: [], durationSeconds: 1,
  }) as unknown as Track);
  const asked: number[] = [];
  const load = async (_: Track[], page: number) => { asked.push(page); return { songs: songs(page * 16), more: true }; };
  const first = suggestionsFor("liked", load);
  first.start();
  await settle();
  // Enough other playlists push it out of memory, as closing the app does.
  for (let index = 0; index < 21; index++) suggestionsFor(`other ${index}`, load);
  const next = suggestionsFor("liked", load);
  expect(next).not.toBe(first);
  expect(ids(next)).toBe("0 1 2 3 4");
  expect(next.snapshot().loading).toBe(false);
  next.start();
  await settle();
  expect(asked).toEqual([0]);
  next.refresh();
  expect(ids(next)).toBe("5 6 7 8 9");
  await settle();
  expect(asked).toEqual([0, 1]);
});
