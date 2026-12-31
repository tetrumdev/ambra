import type { ServerAdmin } from "../api/localServer";

/** The dialog open now: one that invites a friend to a server, or joins one with `link` (or a code still to type). */
export type InviteDialog = { id: number } & ({ kind: "invite"; admin: ServerAdmin } | { kind: "join"; link: string | null });

let shown: InviteDialog | null = null;
let opened = 0;
const listeners = new Set<() => void>();
function show(next: InviteDialog | null) {
  shown = next;
  for (const listener of listeners) listener();
}
export const inviteDialog = () => shown;
export const subscribeInviteDialog = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const openInvite = (admin: ServerAdmin) => show({ id: ++opened, kind: "invite", admin });
export const openJoin = (link: string | null = null) => show({ id: ++opened, kind: "join", link });
/** Closes that dialog, unless another has taken its place. */
export const closeInviteDialog = (id: number) => { if (shown?.id === id) show(null); };
