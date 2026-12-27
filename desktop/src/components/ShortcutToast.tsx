import { useEffect, useRef, useState } from "react";
import { useStableCallback } from "../hooks/useStableCallback";
import { acceptsPlaybackShortcut } from "../utils/keyboard";
import { expressiveMotion } from "../utils/motion";
import { announceShortcut, matchesShortcut, type ShortcutNotice } from "../utils/shortcuts";
import "./ShortcutToast.css";

const SHOWN_MS = 1400;
/** Long enough to read, decide and reach the button. */
const UNDO_SHOWN_MS = 6000;

/** A brief notice above the player bar saying what an action or keyboard shortcut just did (announceShortcut). */
export function ShortcutToast() {
  const [notice, setNotice] = useState<ShortcutNotice & { sequence: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hold = () => clearTimeout(timer.current);
  const hideAfter = (milliseconds: number) => {
    hold();
    timer.current = setTimeout(() => setNotice(null), milliseconds);
  };
  const show = useStableCallback((event: Event) => {
    const { detail } = event as CustomEvent<ShortcutNotice>;
    setNotice(current => ({ ...detail, sequence: (current?.sequence ?? 0) + 1 }));
    hideAfter(detail.undo ? UNDO_SHOWN_MS : SHOWN_MS);
  });
  const undo = async () => {
    const change = notice?.undo;
    if (!change) return;
    hold();
    setNotice(null);
    const undone = await Promise.resolve().then(change).catch(() => false);
    announceShortcut(undone === false ? "Couldn’t undo" : "Undone");
  };
  const undoByKey = useStableCallback((event: KeyboardEvent) => {
    if (!notice?.undo || !matchesShortcut(event, "undo") || !acceptsPlaybackShortcut(event)) return;
    event.preventDefault();
    void undo();
  });
  useEffect(() => {
    window.addEventListener("ambra:shortcut", show);
    window.addEventListener("keydown", undoByKey);
    return () => {
      window.removeEventListener("ambra:shortcut", show);
      window.removeEventListener("keydown", undoByKey);
      clearTimeout(timer.current);
    };
  }, [show, undoByKey]);
  // Kept up while the pointer or focus is on it, so Undo doesn't vanish from under either.
  const held = notice?.undo && {
    onPointerEnter: hold, onFocus: hold,
    onPointerLeave: () => hideAfter(SHOWN_MS), onBlur: () => hideAfter(SHOWN_MS),
  };
  return <div className="shortcutToast" role="status" aria-live="polite">
    {notice && <span className="shortcutToastBody uiFeedbackPill" data-undo={notice.undo ? "" : undefined} {...held} key={expressiveMotion() ? notice.sequence : undefined}>
      <span key={notice.sequence} className="shortcutToastText">{notice.text}</span>
      {notice.undo && <button type="button" className="shortcutToastUndo" onClick={() => void undo()}>Undo</button>}
    </span>}
  </div>;
}
