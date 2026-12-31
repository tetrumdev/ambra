/**
 * Friends' invites, the same on desktop and phone: a code of 8 letters and digits, and the
 * `ambra://join/` link made of it, which opens the app on its join screen.
 */
export type Friend = { id: string; name: string; expiresAtMs: number | null; listening: boolean };
/** An invite nobody has used yet. `code` is missing from servers that only make links. */
export type OpenInvite = { id: string; name: string; hours: number | null; expiresAtMs: number; code?: string | null };
/** `codes`: this server makes invites without a name, and with a code. */
export type Friends = { friends: Friend[]; invites: OpenInvite[]; codes?: boolean };
/** An invite to show. No `code` when the relays couldn't be reached: only its link works then. */
export type Invite = { id: string; payload: string; svg: string | null; code?: string | null; expiresAtMs?: number };

/** How long a friend may stay, in hours; "" until removed. */
export const STAYS = [
  { value: "24", label: "A day" },
  { value: "168", label: "A week" },
  { value: "720", label: "A month" },
  { value: "", label: "Until removed" },
];

const JOIN = "ambra://join/";
const PAGE = "https://ambra.tetrum.dev/join#";
/**
 * The link to send: a page that opens the app (`website/public/join.html`), since most chat apps
 * don't make an `ambra://` link one to tap. A browser keeps what follows the # to itself, so the
 * website never learns the invite.
 */
export const webLink = (link: string) => PAGE + link.replace(/^ambra:\/\/(join\/)?/i, "");
/** The `ambra://` link behind one that was sent, also when the message around it was pasted along. */
export const appLink = (text: string) =>
  text.replace(/^.*?https:\/\/ambra\.tetrum\.dev\/join\/?#(pair\/)?(\S+).*$/is, (_, pair, rest) => (pair ? "ambra://pair/" : JOIN) + rest).trim();
/** Whether a link is a friend's invite rather than one that pairs a device of one's own. */
export const isInvite = (link: string) => appLink(link).toLowerCase().startsWith(JOIN) || link.includes("?invite=");
/** Whether a link is any that this app opens. */
export const isAmbraLink = (link: string) => /^\s*ambra:\/\/(join|pair)\//i.test(link);

/** A code as it's typed: capitals in two groups. An invite link becomes its code; one that pairs a device stays as it is. */
export function typedCode(text: string) {
  const link = appLink(text).replace(/^ambra:\/\/join\//i, "");
  if (/^ambra:/i.test(link)) return link;
  const code = link.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 8);
  return code.length > 4 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}
/** The link for what was typed, once it's all there. */
export function typedLink(typed: string) {
  const link = appLink(typed);
  if (isAmbraLink(link)) return link;
  return typed.length === 9 ? JOIN + typed : null;
}

/** What to send a friend. */
export const inviteMessage = (invite: Invite) => `Listen along with me on Ambra: ${webLink(invite.payload)}`;

/** The friend an invite just let in, once it has been used. */
export function joinedWith(invite: Pick<Invite, "id">, before: Friends, now: Friends): Friend | "used" | null {
  if (now.invites.some(open => open.id === invite.id)) return null;
  return now.friends.find(friend => !before.friends.some(known => known.id === friend.id)) ?? "used";
}
