import { useEffect, useRef } from "react";
import { IconButton } from "../design-system/IconButton";
import { isUnmodifiedKey } from "../utils/keyboard";
import { matchesShortcut } from "../utils/shortcuts";
import { usePageFilter } from "../hooks/usePageFilter";
import "./PageFilterBar.css";

export type PageFilterBarProps = {
  query: string;
  onQueryChange: (query: string) => void;
  onClose: () => void;
  /** Changes whenever / is pressed again, to bring focus back. */
  focusRequest: number;
  /** The filter shortcut pressed in the bar with nothing typed. */
  onShortcutAgain?: () => void;
  /** Songs shown, for a list that counts its own rather than reporting to the page. */
  matches?: number;
  /** What the page lists. */
  unit?: "song" | "artist" | "album" | "setting" | "item";
  label?: string;
  className?: string;
};

/** Narrows what the current page lists; the app-wide search stays separate. */
export function PageFilterBar({
  query, onQueryChange, onClose, focusRequest, onShortcutAgain, unit = "song", label = `Filter ${unit}s on this page`, className = "", ...props
}: PageFilterBarProps) {
  const input = useRef<HTMLInputElement>(null);
  const page = usePageFilter();
  const matches = props.matches ?? page.matches;

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [focusRequest]);

  return <div className={`pageFilter uiSearch ${className}`} role="search" aria-label={label}>
    <input ref={input} className="pageFilterInput" value={query} placeholder="Filter"
      aria-label={label} spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off"
      onChange={event => onQueryChange(event.target.value)}
      onBlur={() => { if (!query.trim()) onClose(); }}
      onKeyDown={event => {
        if (onShortcutAgain && !query && matchesShortcut(event.nativeEvent, "filterPage")) {
          event.preventDefault();
          onShortcutAgain();
        } else if (isUnmodifiedKey(event.nativeEvent, "Escape")) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        } else if (isUnmodifiedKey(event.nativeEvent, "Enter")) {
          event.preventDefault();
          // Keeps the filter, and hands the keyboard back to playback shortcuts.
          input.current?.blur();
        }
      }} />
    {query.trim() && <span className="pageFilterCount" aria-live="polite">
      {matches === 0 ? "No matches" : `${matches.toLocaleString()} ${matches === 1 ? unit : `${unit}s`}`}
    </span>}
    <IconButton icon="/x.svg" label="Close filter" data-tooltip="Close (Esc)"
      onMouseDown={event => event.preventDefault()} onClick={onClose} />
  </div>;
}
