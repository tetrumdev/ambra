/** Whether a menu, panel or dialog is open over the player, which keeps its controls and lyrics from leaving meanwhile. */
export function isPlayerMenuOpen() {
  return document.querySelector("dialog[open], #trackMenuBackdrop, [data-click-menu-backdrop], .lyricsSyncPanel") !== null;
}
