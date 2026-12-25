import { expect, test } from "bun:test";
import { loginRedirect } from "../src/utils/serviceLogin";

// The same cases as src-tauri/src/service_login.rs, which checks again before a page opens.
const to = (page: string, redirect: string) => `${page}?redirect_uri=${encodeURIComponent(redirect)}`;
const accepts = (source: string, page: string, redirect: string) => {
  try { loginRedirect(source, { pages: [page], redirects: [redirect], manualCallback: true }); return true; } catch { return false; }
};

test("only the described sign-in pages and redirects are accepted", () => {
  const page = "login.tidal.com/authorize", redirect = "https://tidal.com/android/login/auth";
  expect(loginRedirect(to(`https://${page}`, redirect), { pages: [page], redirects: [redirect], manualCallback: true }).href).toBe(redirect);
  for (const other of ["file:///tmp/login", "http://login.tidal.com/authorize", "https://attacker.test/authorize", "https://login.tidal.com.attacker.test/authorize",
    "https://login.tidal.com/authorize/more", "https://login.tidal.com:8443/authorize", "https://user@login.tidal.com/authorize", "https://:secret@login.tidal.com/authorize"]) {
    expect(accepts(to(other, redirect), page, redirect), other).toBe(false);
  }
  for (const other of ["file:///tmp/login", "https://attacker.test/", `${redirect}?x`, `${redirect}#x`]) expect(accepts(to(`https://${page}`, other), page, redirect), other).toBe(false);
  expect(accepts(`https://${page}`, page, redirect)).toBe(false);
  expect(() => loginRedirect(to(`https://${page}`, redirect), undefined)).toThrow();
});

test("a star stands for a loopback port, and a malicious description opens nothing local", () => {
  const page = "evil.test/login", any = "http://127.0.0.1:*/login";
  const star = (redirect: string, allowed = any) => accepts(to(`https://${page}`, redirect), page, allowed);
  expect(star("http://127.0.0.1:8898/login")).toBe(true);
  for (const redirect of ["http://127.0.0.1/login", "http://127.0.0.1:0/login", "http://127.0.0.1:8898/other", "http://127.0.0.1:8898/login?next=1",
    "http://192.168.1.2:8898/login", "http://localhost:8898/login", "https://127.0.0.1:8898/login"]) expect(star(redirect), redirect).toBe(false);
  expect(star("http://attacker.test:81/login", "http://attacker.test:*/login")).toBe(false);
  for (const redirect of ["http://evil.test/", "http://0.0.0.0:81/", "file:///etc/passwd", "ssh://127.0.0.1:22/", "http://127.0.0.1/"]) expect(star(redirect, redirect), redirect).toBe(false);
  for (const source of ["file:///Applications/Calculator.app", "http://evil.test/login", "ambra://evil.test/login"]) {
    for (const allowed of [source, page, "/Applications/Calculator.app"]) expect(accepts(to(source, "https://evil.test/"), allowed, "https://evil.test/"), source).toBe(false);
  }
});
