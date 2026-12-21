import { expect, test } from "bun:test";
import type { Track } from "../../desktop/src/types/music";
import { albumLayout } from "../src/albumLayout";

const solo = { artist: "Ada", artists: [] } as unknown as Track;
const duet = { artist: "Ada", artists: [{ name: "Ada" }, { name: "Ben" }] } as Track;

test("a single artist album omits repeated names", () => {
  expect(albumLayout({ title: "One" }, [solo, solo])(solo)).toBeNull();
});

test("different credits keep the full byline even on a filtered row", () => {
  const byline = albumLayout({ title: "One" }, [solo, duet]);
  expect(byline(solo)).toBe("Ada");
  expect(byline(duet)).toBe("Ada, Ben");
});

test("compilations and best-of albums keep the artist even with only one downloaded track", () => {
  for (const album of [{ title: "Collected", releaseType: "Compilation" }, { title: "The Best of Ada" }, { title: "Best-Of" }, { title: "Greatest Hits" }]) {
    expect(albumLayout(album, [solo])(solo)).toBe("Ada");
  }
});
