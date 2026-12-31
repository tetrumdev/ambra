import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { moveSidebar } from "../utils/keyboardNav";
import { matchesShortcut } from "../utils/shortcuts";
import { useStableCallback } from "./useStableCallback";

/** The search field its shortcut summons at the top of a sidebar. The sidebar shows what `query` finds. */
export function useSidebarSearch({ root, placeholder, label, openBest, onSummon }: {
  root: RefObject<HTMLElement | null>;
  placeholder: string;
  label: string;
  /** Enter in the field: opens the best match. */
  openBest: () => void;
  onSummon?: () => void;
}): { query: string; field: ReactNode; onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void } {
  const input = useRef<HTMLInputElement>(null);
  /** Null while closed. */
  const [text, setText] = useState<string | null>(null);

  const summon = useStableCallback((event: KeyboardEvent) => {
    if (!matchesShortcut(event, "filterSidebar") || root.current?.closest("[inert]")) return;
    event.preventDefault();
    if (event.repeat) return;
    setText(current => current ?? "");
    onSummon?.();
    requestAnimationFrame(() => { input.current?.focus(); input.current?.select(); });
  });
  useEffect(() => {
    window.addEventListener("keydown", summon);
    return () => window.removeEventListener("keydown", summon);
  }, [summon]);

  function handleFieldKey(event: React.KeyboardEvent<HTMLInputElement>) {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step && event.key !== "Enter" && event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (step) {
      moveSidebar(root.current?.parentElement, step);
      return;
    }
    if (event.key === "Enter") openBest();
    event.currentTarget.blur();
    setText(null);
  }

  return {
    query: text?.trim() ?? "",
    field: text !== null && <input
      ref={input}
      className="sidebarFilterInput"
      type="search"
      placeholder={placeholder}
      aria-label={label}
      spellCheck={false}
      autoComplete="off"
      value={text}
      onChange={event => setText(event.currentTarget.value)}
      onKeyDown={handleFieldKey}
      onBlur={event => { if (!event.currentTarget.value.trim()) setText(null); }}
    />,
    // Picking something from the sidebar by keyboard hands the keyboard back to the page.
    onKeyDown: event => {
      const target = event.target as HTMLElement;
      if (event.key !== "Enter" || !target.matches(".sidebarBtn")) return;
      requestAnimationFrame(() => {
        if (document.activeElement === target) target.blur();
        setText(null);
      });
    },
  };
}
