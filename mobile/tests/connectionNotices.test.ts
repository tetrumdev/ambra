import { expect, test } from "bun:test";
import { playbackNotice, serverConnectionNotice } from "../src/connectionNotices";

test("the startup dot waits for a connection attempt to finish", () => {
  for (const state of ["Offline", "DiscoveringLocal", "ConnectingLocal", "ConnectingTailcat", "Authenticating", "Reconnecting"]) {
    expect(serverConnectionNotice({ state }, false, false)).toBeUndefined();
  }
  expect(serverConnectionNotice({ state: "Offline", error: "Can't reach the server" }, false, false)).toBe("Can't reach the server");
  expect(serverConnectionNotice({ state: "Offline", error: "Can't reach the server" }, false, true)).toBe("No network");
  expect(serverConnectionNotice({ state: "ConnectedLocal" }, true, false)).toBeNull();
});

const phone = { endpointId: "this-phone", endpointName: "iPhone", deviceId: "system", deviceName: "iPhone" };

test("the player hides reports that its own phone is offline", () => {
  for (const message of ["Waiting for iPhone to reconnect", "Audio output iPhone is offline", "Output iPhone not connected"])
    expect(playbackNotice(message, phone, phone.endpointId)).toBeNull();
  expect(playbackNotice("Audio output iPhone is offline", phone, undefined)).toBeNull();
});

test("remote output and audio playback errors still reach the player", () => {
  const remoteError = "Audio output iPhone is offline";
  expect(playbackNotice(remoteError, { ...phone, endpointId: "other-phone" }, phone.endpointId)).toBe(remoteError);
  const audioError = "This song's service is disconnected";
  expect(playbackNotice(audioError, phone, phone.endpointId)).toBe(audioError);
});
