import { readFileSync } from "node:fs";
import { join } from "node:path";

/** What `GET /api/providers` says of a service, from a copy of the manifest the server ships (server/providers). */
export function described(id: string, state = "running", signedIn = false): Record<string, unknown> {
  const { executable: _, ...manifest } = JSON.parse(readFileSync(join(import.meta.dir, `manifests/${id}.json`), "utf8"));
  return { ...manifest, state, error: null, previousVersion: null, account: { signedIn, capabilities: signedIn ? manifest.capabilities : [] } };
}

/** A service no app was built with. */
export const demo = {
  id: "demo", name: "Demo Tunes", version: "1.0.0", api: { major: 1, minor: 0 }, publisher: "someone", description: "", homepage: "", license: "MIT",
  capabilities: ["search", "playback", "playlists", "playlistEdit", "recommendations"],
  display: { icon: "icon.svg", accent: "#123456", lossless: true, order: 15, mixesTitle: "Demo mixes" },
  login: { pages: ["demo.example/authorize"], redirects: ["http://127.0.0.1:*/demo"], manualCallback: true },
  linkHosts: ["demo.example"], artwork: { hosts: [".demo-cdn.example"], thumbnail: { after: "_", size: "300", only: [] } },
  state: "running", error: null, previousVersion: null,
  account: { signedIn: true, capabilities: ["search", "playback", "playlists", "playlistEdit", "recommendations"] },
};
