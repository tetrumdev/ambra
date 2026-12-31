import { afterEach, expect, mock, test } from "bun:test";

let friend = true;
globalThis.window ??= { fetch: globalThis.fetch } as never;
const core = await import("@tauri-apps/api/core");
mock.module("@tauri-apps/api/core", () => ({
  ...core,
  isTauri: () => true,
  invoke: async () => ({ baseUrl: "http://127.0.0.1:1", server: { id: "h", name: "Home", publicKey: "h", address: "x", friend }, clientId: "d" }),
}));
const { connectToServer, setServerOnline } = await import("../src/api/serverConnection");
const { trackPlaybackActions } = await import("../src/utils/trackMenu");
const labels = () => trackPlaybackActions({ play() {}, playOnly() {}, playNext() {}, addToQueue() {} }).map(action => action.label);

afterEach(() => setServerOnline(false));

test("a friend adds to the server's queue, and still plays their own music apart from it", async () => {
  await connectToServer();
  setServerOnline(true);
  expect(labels()).toEqual(["Play Next", "Add to Queue"]);
  setServerOnline(false);
  expect(labels()).toContain("Play Alone");
  friend = false;
  await connectToServer();
  setServerOnline(true);
  expect(labels()).toContain("Play Alone");
});
