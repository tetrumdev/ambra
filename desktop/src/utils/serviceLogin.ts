import type { ProviderLogin } from "./providers";

/** Whether `redirect` is exactly `allowed`, where `*` stands for any port of 127.0.0.1. */
function redirectMatches(redirect: URL, allowed: string) {
  const loopback = redirect.protocol === "http:" && redirect.hostname === "127.0.0.1" && redirect.port !== "" && redirect.port !== "0";
  const anyPort = "http://127.0.0.1:*";
  if (allowed.startsWith(anyPort)) {
    const path = allowed.slice(anyPort.length);
    return loopback && path.startsWith("/") && redirect.pathname === path && redirect.search === "";
  }
  return (loopback || redirect.protocol === "https:") && redirect.href === allowed;
}

/**
 * The callback address of a sign-in page the server gave, when the service's description allows both;
 * throws otherwise. Desktop and phone ask this before a page opens. Desktop's backend checks the same
 * again, by the same rules (`src-tauri/src/service_login.rs`): whatever a server says, only an https
 * page opens, and the callback goes to an https address or a port of this device.
 */
export function loginRedirect(source: string, login: ProviderLogin | undefined): URL {
  const parse = (value: string | null) => { try { return new URL(value ?? ""); } catch { return null; } };
  const plain = (url: URL) => url.username === "" && url.password === "";
  const page = parse(source);
  if (!page || page.protocol !== "https:" || !plain(page) || page.port !== "" || !login?.pages.includes(page.hostname + page.pathname)) {
    throw new Error("This is not a trusted service sign-in page.");
  }
  const redirect = parse([...page.searchParams].find(([key]) => key === "redirect_uri" || key === "redirect_url")?.[1] ?? null);
  if (!redirect || !plain(redirect) || redirect.hash || !login.redirects.some(allowed => redirectMatches(redirect, allowed))) {
    throw new Error("Unexpected service sign-in redirect.");
  }
  return redirect;
}
