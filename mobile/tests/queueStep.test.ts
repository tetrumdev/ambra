import { expect, test } from "bun:test";
import { queueStep } from "../src/queueModel";

const item = (id: string) => ({ globalTrackId: id, source: { kind: "playlist" as const, id: "p", entryId: Number(id.slice(1)) } });
const played = (id: string) => ({ ...item(id), historyId: id, playedAt: "" });

test("the playhead wipes ahead on a skip, back on previous, and not for a new queue", () => {
  const before = { current: item("s2"), upcoming: [item("s3"), item("s4")], history: [played("s1")] };
  expect(queueStep(before, { current: item("s3"), upcoming: [item("s4")], history: [played("s1"), played("s2")] })).toBe(1);
  expect(queueStep(before, { current: item("s1"), upcoming: [item("s2"), item("s3"), item("s4")], history: [] })).toBe(-1);
  expect(queueStep(before, { current: item("s9"), upcoming: [item("s8")], history: [] })).toBe(0);
});
