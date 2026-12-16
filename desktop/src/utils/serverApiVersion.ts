// Keep in sync with the native bridge's API version in crates/ambra-net/src/lib.rs.
const API_VERSION = "2";
export const serverApiHeaders = { "x-ambra-api-version": API_VERSION };

export function withMediaAccess(url: string, token: string): string {
  const hash = url.indexOf("#");
  const [path, fragment] = hash < 0 ? [url, ""] : [url.slice(0, hash), url.slice(hash)];
  const query = path.includes("?") ? "&" : "?";
  return `${path}${query}access_token=${API_VERSION}.${encodeURIComponent(token)}${fragment}`;
}

export function withoutMediaAccess(url: string): string {
  return url.replace(/([?&])access_token=[^&#"\\]*&?/, "$1")
    .replace(/[?&](?=#|$)/, "");
}
