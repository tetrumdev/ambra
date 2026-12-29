import { expect, test } from "bun:test";
import { handoffOffer, offerStands, playMovesHere, type HandoffView } from "../src/utils/handoff";

const output = (id: string) => ({ endpointId: id, deviceId: "", endpointName: id.toUpperCase(), deviceName: "Speakers" });
const view = (change: Partial<HandoffView> = {}): HandoffView => ({
  playing: false, output: output("pc"), outputs: [output("pc")], outputOnline: true, steeredBy: null, ...change,
});

test("play starts on the device it's pressed on", () => {
  // Paused at the computer, then the phone picked up; and the other way round.
  expect(playMovesHere(view({ steeredBy: "pc" }), "phone")).toBe(true);
  expect(playMovesHere(view({ output: output("phone"), outputs: [output("phone")], steeredBy: "phone" }), "pc")).toBe(true);
  // Glancing at the phone changed nothing: the computer still plays its own.
  expect(playMovesHere(view({ steeredBy: "pc" }), "pc")).toBe(false);
});

test("a remote resumes the output it paused, unless that has gone", () => {
  expect(playMovesHere(view({ steeredBy: "phone" }), "phone")).toBe(false);
  expect(playMovesHere(view({ steeredBy: "phone", outputOnline: false }), "phone")).toBe(true);
});

test("music that plays, Spotify Connect and an unknown session are never moved by play", () => {
  expect(playMovesHere(view({ playing: true, steeredBy: "pc" }), "phone")).toBe(false);
  expect(playMovesHere(view({ spotifyConnect: {} }), "phone")).toBe(false);
  expect(playMovesHere(null, "phone")).toBe(false);
  expect(playMovesHere(view(), undefined)).toBe(false);
  expect(playMovesHere(view({ output: null, outputs: [] }), "phone")).toBe(true);
  expect(playMovesHere(view({ outputs: [output("pc"), output("phone")] }), "phone")).toBe(false);
});

test("music playing elsewhere is offered here on opening, and only then", () => {
  const playing = view({ playing: true });
  expect(handoffOffer(playing, "phone", true)).toMatchObject({ kind: "here", name: "PC" });
  expect(handoffOffer(playing, "phone", false)).toBeNull();
  expect(handoffOffer(view(), "phone", true)).toBeNull();
  expect(handoffOffer(playing, "pc", true)).toBeNull();
});

test("a device coming online is offered the music only by the one playing it", () => {
  const playing = view({ playing: true, arrival: { output: output("phone"), atMs: 1 } });
  expect(handoffOffer(playing, "pc", false)).toMatchObject({ kind: "there", name: "PHONE" });
  expect(handoffOffer(playing, "tablet", false)).toBeNull();
  expect(handoffOffer({ ...playing, playing: false }, "pc", false)).toBeNull();
  expect(handoffOffer({ ...playing, outputs: [output("pc"), output("phone")] }, "pc", false)).toBeNull();
});

test("a friend's device can join the music but never holds it", () => {
  const playing = view({ playing: true, arrival: { output: output("sam"), atMs: 1, friend: true } });
  expect(handoffOffer(playing, "pc", false)).toMatchObject({ kind: "there", friend: true });
  const joined = view({ playing: true, outputs: [output("sam"), output("pc")], friends: ["sam"] });
  expect(handoffOffer(joined, "phone", true)).toMatchObject({ name: "PC" });
  // Only the friend is left on a paused session: play starts where it's pressed.
  expect(playMovesHere(view({ outputs: [output("sam")], friends: ["sam"], steeredBy: "pc" }), "pc")).toBe(true);
});

test("an offer goes once the music stops or moves", () => {
  const playing = view({ playing: true });
  const offer = handoffOffer(playing, "phone", true)!;
  expect(offerStands(offer, playing)).toBe(true);
  expect(offerStands(offer, view())).toBe(false);
  expect(offerStands(offer, view({ playing: true, outputs: [output("phone")] }))).toBe(false);
});
