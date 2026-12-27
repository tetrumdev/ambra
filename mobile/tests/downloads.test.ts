import { expect, mock, test } from "bun:test";

const calls: string[] = [];
const progress: { jobId: number; done: number; finished: boolean }[] = [];
const saved = new Set<string>();
const running = new Set<string>();
let jobs: unknown[] = [];
mock.module("react-native", () => ({ Platform: { OS: "ios" }, AppState: { addEventListener: () => ({ remove() {} }) } }));
mock.module("expo-constants", () => ({ default: { deviceName: "Phone" } }));
mock.module("expo-file-system/legacy", () => ({ documentDirectory: null }));
mock.module("../../desktop/src/utils/remoteTrack", () => ({ remoteTrack: () => ({}) }));
mock.module("../modules/ambra-activity/src", () => ({
  showDownloadActivity: async () => {}, subscribeDownloadExpiry: () => () => {},
  finishDownloadActivity: async () => { calls.push("activity saved"); }, endDownloadActivity: async () => { calls.push("activity gone"); },
}));
mock.module("../modules/ambra-network/src", () => ({
  nativeNetworkAvailable: true,
  networkCall: async (operation: string, args: { provider?: string; providerTrackId?: string; id?: string }) => {
    if (operation === "offline_download") { const id = `${args.provider}:${args.providerTrackId}`; calls.push(`start ${id}`); running.add(id); return { id }; }
    if (operation === "offline_cancel") { calls.push(`cancel ${args.id}`); running.delete(args.id!); return null; }
    if (operation === "offline_jobs") return Object.fromEntries([...[...running].map(id => [id, { state: "running" }]), ...[...saved].map(id => [id, { state: "done" }])]);
    if (operation === "offline_list") return [...saved].map(id => ({ id, requestedQuality: "max", url: id }));
    return null;
  },
}));
mock.module("../src/client", () => ({
  Unpaired: class extends Error {}, clientId: async () => "phone",
  request: async (path: string, options?: { body?: string }) => {
    if (path.includes("/jobs?")) { const next = jobs; jobs = []; if (!next.length) await new Promise(resolve => setTimeout(resolve, 20)); return next; }
    if (path.endsWith("/progress")) progress.push(JSON.parse(options!.body!));
    return { entries: [], jobs: [] };
  },
}));

const until = async (met: () => boolean) => { for (let tries = 0; !met(); tries++) { if (tries > 300) throw new Error("never happened"); await new Promise(resolve => setTimeout(resolve, 10)); } };
const save = (id: string) => { running.delete(id); saved.add(id); };

test("a pause lets go of the song under way and going on starts it again; a stop ends every job", async () => {
  const { downloadsSnapshot, followPhoneDownloads, pauseDownloads, resumeDownloads, stopDownloads } = await import("../src/downloads");
  const songs = (...ids: string[]) => ids.map(providerTrackId => ({ provider: "tidal", providerTrackId }));
  jobs = [{ id: 1, tracks: songs("1", "2", "3"), quality: "max" }, { id: 2, tracks: songs("4"), quality: "max" }];
  const leave = followPhoneDownloads();
  await until(() => running.has("tidal:1"));
  save("tidal:1");
  await until(() => running.has("tidal:2"));
  pauseDownloads();
  await until(() => calls.includes("cancel tidal:2"));
  expect(downloadsSnapshot()).toMatchObject({ paused: true, active: { done: 1, total: 3, current: "tidal:2", upcoming: ["tidal:3", "tidal:4"] } });
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(running.size).toBe(0);
  resumeDownloads();
  await until(() => running.has("tidal:2"));
  expect(calls.filter(call => call === "start tidal:2")).toHaveLength(2);
  stopDownloads();
  await until(() => downloadsSnapshot().active === null);
  await until(() => progress.filter(report => report.finished).length === 2);
  expect(progress.filter(report => report.finished)).toMatchObject([{ jobId: 1, done: 1 }, { jobId: 2, done: 0 }]);
  expect(calls).not.toContain("start tidal:3");
  expect(calls).not.toContain("activity saved");
  leave();
});
