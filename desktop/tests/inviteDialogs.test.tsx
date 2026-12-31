import { afterAll, afterEach, beforeAll, expect, jest, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ServerAdmin } from "../src/api/localServer";
import { closeInviteDialog, inviteDialog, openInvite, openJoin } from "../src/utils/inviteDialogs";

const calls: { command: string; args: unknown }[] = [];
const long = "ambra://pair/abc?invite=K7QM2XPD";
const core = { ...await import("@tauri-apps/api/core") };
mock.module("@tauri-apps/api/core", () => ({
  ...core,
  isTauri: () => false,
  invoke: async (command: string, args: unknown) => {
    calls.push({ command, args });
    if (command === "read_invite") return { address: long, serverName: "Sam’s PC" };
    if (command === "start_pairing") return { requestId: "r1", code: "" };
    if (command === "poll_pairing") return "rejected";
  },
}));

const dom = new Window({ url: "http://localhost/" });
let root: Root | undefined;
beforeAll(() => Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, Element: dom.Element, HTMLElement: dom.HTMLElement, HTMLDialogElement: dom.HTMLDialogElement,
  CustomEvent: dom.CustomEvent, localStorage: dom.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
}));
afterEach(async () => {
  await act(async () => { const open = inviteDialog(); if (open) closeInviteDialog(open.id); root?.unmount(); });
  jest.useRealTimers();
  calls.length = 0;
});
afterAll(() => dom.happyDOM.abort());

async function mount() {
  const { InviteDialogs } = await import("../src/components/InviteDialogs");
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<InviteDialogs />));
  const button = (name: string) => [...host.querySelectorAll("button")].find(item => item.textContent === name);
  return { host, button, title: () => host.querySelector("h2")?.textContent };
}

test("an invite shows its code, is reused until it's sent, and says who joined", async () => {
  jest.useFakeTimers();
  const asked: unknown[] = [];
  let friends: { id: string; name: string }[] = [];
  let invites: { id: string; hours: number }[] = [];
  const admin = (async (command: { type: string; invite?: unknown }) => {
    if (command.type === "friends") return { friends, invites, codes: true };
    asked.push(command.invite);
    invites = [{ id: "i1", hours: 24 }];
    return { id: "i1", payload: "ambra://join/K7QM-2XPD", svg: "<svg/>", code: "K7QM-2XPD" };
  }) as unknown as ServerAdmin;
  const view = await mount();
  await act(async () => openInvite(admin));
  expect(view.host.querySelector("output")?.textContent).toBe("K7QM-2XPD");
  await act(async () => closeInviteDialog(inviteDialog()!.id));
  await act(async () => openInvite(admin));
  expect(asked).toEqual([{ hours: 24 }, { id: "i1" }]);
  invites = [];
  friends = [{ id: "f1", name: "Robin" }];
  await act(async () => { jest.advanceTimersByTime(2000); });
  expect(view.title()).toBe("Robin joined");
});

test("a link only looks the invite up; joining is asked, with a name", async () => {
  const view = await mount();
  await act(async () => openJoin("ambra://join/K7QM-2XPD"));
  expect(view.title()).toBe("Join Sam’s PC");
  expect(calls.map(call => call.command)).toEqual(["read_invite"]);
  expect(view.button("Join")?.disabled).toBe(true);
});
