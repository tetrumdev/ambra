import { expect, test } from "bun:test";
import { inviteMessage, isAmbraLink, isInvite, joinedWith, typedCode, typedLink, webLink } from "../src/utils/invites";

test("a code is grouped as it's typed, and becomes a link once it's all there", () => {
  expect(typedCode("k7q")).toBe("K7Q");
  expect(typedCode("k7qm2")).toBe("K7QM-2");
  expect(typedCode(" k7qm-2xpd extra")).toBe("K7QM-2XPD");
  expect(typedCode("ambra://join/K7QM-2XPD ")).toBe("K7QM-2XPD");
  expect(typedCode("ambra://pair/abc")).toBe("ambra://pair/abc");
  expect(typedLink("K7QM-2")).toBeNull();
  expect(typedLink("K7QM-2XPD")).toBe("ambra://join/K7QM-2XPD");
  expect(typedLink("ambra://nowhere/1")).toBeNull();
});

test("a friend's invite is told apart from a link that pairs one's own device", () => {
  expect(isInvite("ambra://join/K7QM-2XPD")).toBe(true);
  expect(isInvite("ambra://pair/abc?invite=K7QM2XPD")).toBe(true);
  expect(isInvite("ambra://pair/abc")).toBe(false);
  expect(isAmbraLink("https://example.com/ambra://join/x")).toBe(false);
});

test("the link that's sent goes through the website, whose page opens the same invite in the app", async () => {
  const page = await Bun.file(new URL("../../website/public/join.html", import.meta.url)).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)![1];
  const opened = (link: string) => {
    const parts: Record<string, { href?: string; hidden?: boolean; textContent?: string }> = {};
    const location = { hash: new URL(link).hash, href: "" };
    new Function("location", "document", "addEventListener", script)(location, { getElementById: (id: string) => parts[id] ??= {} }, (type: string, run: () => void) => { if (type === "load") run(); });
    return location.href;
  };
  for (const link of ["ambra://join/K7QM-2XPD", "ambra://pair/a-b_c?invite=K7QM2XPD"]) {
    const sent = webLink(link);
    expect(new URL(sent).pathname).toBe("/join");
    expect(opened(sent)).toBe(link);
    expect(isInvite(sent)).toBe(true);
    expect(typedLink(typedCode(inviteMessage({ id: "i", payload: link, svg: null })))).toBe(link);
  }
  expect(webLink("ambra://join/K7QM-2XPD")).toBe("https://ambra.tetrum.dev/join#K7QM-2XPD");
  for (const other of ["", "#", "#K7QM", "#javascript:alert(1)", "#pair/abc\"><b>"]) expect(opened(`https://ambra.tetrum.dev/join${other}`)).toBe("");
});

test("the friend who used an invite is the one who wasn't there before", () => {
  const friend = (id: string) => ({ id, name: id, expiresAtMs: null, listening: false });
  const open = { id: "i", name: "", hours: 24, expiresAtMs: 0 };
  const before = { friends: [friend("a")], invites: [open] };
  expect(joinedWith({ id: "i" }, before, before)).toBeNull();
  expect(joinedWith({ id: "i" }, before, { friends: [friend("a"), friend("b")], invites: [] })).toEqual(friend("b"));
  expect(joinedWith({ id: "i" }, before, { friends: [friend("a")], invites: [] })).toBe("used");
});
