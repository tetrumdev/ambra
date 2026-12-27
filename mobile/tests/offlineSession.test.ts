import { expect, mock, test } from "bun:test";

const handedOver: unknown[] = [];
mock.module("expo-audio", () => ({ createAudioPlayer: () => { throw new Error("uses the phone's player"); } }));
mock.module("../src/audioSession", () => ({ configureAudioSession: async () => {} }));
mock.module("../modules/ambra-activity/src", () => ({ subscribeDownloadExpiry: () => () => {}, endDownloadActivity: undefined, setSystemVolume: undefined, systemVolume: undefined }));
mock.module("../src/downloads", () => ({ downloadsSnapshot: () => ({ phone: new Map() }), phoneDownloadUrl: () => null, phonePlayableDownload: (url: string) => url }));
mock.module("../src/phoneEndpoint", () => ({ phoneEndpointInfo: () => ({ id: "phone", name: "Phone" }), phoneEngine: () => null, watchPhoneEngine: () => () => {} }));
mock.module("../src/client", () => ({
  clearOfflineSession: () => {}, lastServerPosition: () => null, lastServerQueue: () => null, notifySession: () => {}, setOfflineSession: () => {},
  handOverToServer: async (queue: unknown) => { handedOver.push(queue); return true; },
}));
const { OfflineSession } = await import("../src/offlineSession");

/** The phone's own player, as far as the session uses it. */
function engine() {
  const state = { currentSource: null as string | null, isPlaying: false, currentTime: 0, loads: [] as unknown[] };
  return {
    state,
    status: () => ({ currentSource: state.currentSource, isPlaying: state.isPlaying, currentTime: state.currentTime, duration: 0, buffering: false, error: null, ended: false }),
    holds: (url: string) => url === state.currentSource,
    wantsToPlay: () => state.isPlaying,
    queueAfter: () => {},
    execute: async (name: string, args: { source?: string; positionSeconds?: number; autoplay?: boolean }) => {
      if (name === "load_native_audio") { state.loads.push(args); state.currentSource = args.source!; state.isPlaying = !!args.autoplay; state.currentTime = args.positionSeconds ?? 0; }
      if (name === "pause_native_audio") state.isPlaying = false;
      if (name === "play_native_audio") state.isPlaying = true;
    },
    release: () => {},
  };
}
const song = { globalTrackId: "qobuz:1", source: { kind: "search", id: "x", entryId: 1 } };
const queue = { version: 1 as const, current: song, upcoming: [], history: [], tracks: [{ globalId: "qobuz:1", name: "One", durationSeconds: 200 }] };
const urlFor = (id: string) => id === "qobuz:1" ? "phone://one" : null;

test("the remembered song starts where it was left, and shows that before it plays", async () => {
  const player = engine();
  const session = new OfflineSession(urlFor, () => {}, queue as never, player as never, { id: "qobuz:1", positionSeconds: 42 });
  expect(session.view().positionSeconds).toBe(42);
  await session.command("play");
  expect(player.state.loads).toEqual([{ source: "phone://one", positionSeconds: 42, autoplay: true }]);
});

test("back in reach, only a phone that is playing hands its queue to the server", async () => {
  handedOver.length = 0;
  const player = engine();
  const session = new OfflineSession(urlFor, () => {}, queue as never, player as never);
  await session.command("play");
  await session.command("pause");
  await session.handBack();
  expect(handedOver).toHaveLength(0);
  await session.command("play");
  await session.handBack();
  expect(handedOver).toHaveLength(1);
});
