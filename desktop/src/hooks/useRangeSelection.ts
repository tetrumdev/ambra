import { useCallback, useEffect, useMemo, useState } from "react";
import { acceptsPlaybackShortcut, SIDEBAR_ROOT } from "../utils/keyboard";
import { matchesShortcut } from "../utils/shortcuts";
import { useStableCallback } from "./useStableCallback";

type SelectionState = { ids: ReadonlySet<string>; anchor: string };
type SelectModifiers = { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean };

const none: ReadonlySet<string> = new Set();
/** The lists' own pages: a click on their empty space clears the selection. */
const LIST_PAGES = ".libraryView, .searchView, .queueView, .playbackSidebarPanel";
const CONTROLS = "button, a, input, label, summary, .uiMenu";

/** Selecting songs as a file list does: a click takes one, Ctrl or Command adds or drops one, Shift takes a range.
 *  `onDelete` answers the delete shortcut; it returns false when the list is out of sight and leaves the key alone. */
export function useRangeSelection(ids: readonly string[], onDelete?: (ids: ReadonlySet<string>) => boolean) {
  const [state, setState] = useState<SelectionState | null>(null);
  const present = useMemo(() => new Set(ids), [ids]);
  // Songs removed or filtered out of the list leave the selection with it.
  const selectedIds = useMemo(() => state ? new Set([...state.ids].filter(id => present.has(id))) : none, [state, present]);

  const toggle = useCallback((id: string) => setState(current => {
    const next = new Set(current?.ids);
    if (!next.delete(id)) next.add(id);
    return next.size ? { ids: next, anchor: id } : null;
  }), []);

  const select = useCallback((id: string, modifiers?: SelectModifiers) => {
    if (modifiers?.shiftKey) {
      setState(current => {
        const to = ids.indexOf(id);
        const from = current ? ids.indexOf(current.anchor) : -1;
        // The anchor stays put, so the next Shift-click can shrink the range as well as grow it.
        return current && from >= 0 && to >= 0
          ? { ids: new Set(ids.slice(Math.min(from, to), Math.max(from, to) + 1)), anchor: current.anchor }
          : { ids: new Set([id]), anchor: id };
      });
    } else if (modifiers?.ctrlKey || modifiers?.metaKey) toggle(id);
    else setState({ ids: new Set([id]), anchor: id });
  }, [ids, toggle]);

  const clear = useCallback(() => setState(null), []);
  const active = selectedIds.size > 0;
  /** Several songs selected: rows show checkboxes, and menus act on them all. */
  const isSelecting = selectedIds.size > 1;

  const deleteSelected = useStableCallback((event: KeyboardEvent) => {
    if (!onDelete || !matchesShortcut(event, "deleteSelected") || !acceptsPlaybackShortcut(event)) return;
    if (event.repeat || document.activeElement?.closest(SIDEBAR_ROOT)) return;
    if (onDelete(selectedIds)) event.preventDefault();
  });

  useEffect(() => {
    if (!active) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      deleteSelected(event);
      // An open menu takes Escape first.
      if (!matchesShortcut(event, "clearSelection") || document.getElementById("trackMenuBackdrop")) return;
      // Escape drops a selection of several and nothing else, so it doesn't also close the screen (such as the queue).
      if (isSelecting) event.preventDefault();
      clear();
    };
    const handleClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      const row = target?.closest<HTMLElement>("[data-track-id]");
      if (row ? !present.has(row.dataset.trackId!) : target?.closest(LIST_PAGES) && !target.closest(CONTROLS)) clear();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("click", handleClick);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("click", handleClick);
    };
  }, [active, isSelecting, present, clear, deleteSelected]);

  return { isSelecting, selectedIds, select, toggle, clear };
}
