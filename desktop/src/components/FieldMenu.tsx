import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useEscapeToClose } from "../hooks/useEscapeToClose";
import { useFadeOutOnUnmount } from "../hooks/useFadeOutOnUnmount";
import { isTypingTarget } from "../utils/keyboard";
import { desktopPlatform } from "../utils/windowChrome";
import "./FieldMenu.css";

type Field = HTMLInputElement | HTMLTextAreaElement;
type Opened = { field: Field; x: number; y: number };

/** macOS gives fields its own menu, and so does a browser. */
export const hasOwnFieldMenu = () => isTauri() && desktopPlatform() !== "other";

async function paste(field: Field) {
  // The page itself may only read the clipboard after asking, in a bubble of the browser's.
  const text = desktopPlatform() === "windows" ? await invoke<string | null>("clipboard_text") : await navigator.clipboard.readText();
  if (!text) return;
  field.focus();
  document.execCommand("insertText", false, text);
}

function Menu({ field, x, y, onClose }: Opened & { onClose: () => void }) {
  const menu = useRef<HTMLDivElement>(null);
  useFadeOutOnUnmount(menu);
  useEscapeToClose(true, onClose);
  useLayoutEffect(() => {
    const element = menu.current!;
    element.showPopover?.();
    element.style.left = `${Math.max(4, Math.min(x, window.innerWidth - element.offsetWidth - 4))}px`;
    element.style.top = `${Math.max(4, Math.min(y, window.innerHeight - element.offsetHeight - 4))}px`;
    const dismiss = (event: Event) => { if (!element.contains(event.target as Node)) onClose(); };
    for (const type of ["pointerdown", "keydown", "wheel"]) window.addEventListener(type, dismiss, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      for (const type of ["pointerdown", "keydown", "wheel"]) window.removeEventListener(type, dismiss, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [x, y, onClose]);
  // Number fields don't tell their selection; copying from one with none does nothing.
  const selected = field.selectionStart === null || field.selectionStart !== field.selectionEnd;
  const copies = selected && field.type !== "password";
  const items = [
    { label: "Cut", keys: "Ctrl+X", enabled: copies && !field.readOnly, run: () => document.execCommand("cut") },
    { label: "Copy", keys: "Ctrl+C", enabled: copies, run: () => document.execCommand("copy") },
    { label: "Paste", keys: "Ctrl+V", enabled: !field.readOnly, run: () => void paste(field).catch(() => {}) },
    { label: "Select All", keys: "Ctrl+A", enabled: field.value !== "", run: () => field.select() },
  ];
  // Inside the field's dialog, when it has one: a modal dialog makes everything outside it inert.
  return createPortal(
    <div ref={menu} popover="manual" className="fieldMenu uiMenu uiMenuPopup" role="menu" aria-label="Edit text"
      // The field keeps its focus and selection, which the items act on.
      onPointerDown={event => event.preventDefault()} onMouseDown={event => event.preventDefault()}>
      {items.map(({ label, keys, enabled, run }) => <button key={label} type="button" className="menuItem" role="menuitem" tabIndex={-1} disabled={!enabled}
        onClick={() => { field.focus(); run(); onClose(); }}>
        <span className="menuItemLabel">{label}</span><kbd>{keys}</kbd>
      </button>)}
    </div>,
    field.closest("dialog") ?? document.body,
  );
}

/** Cut, Copy and Paste for the text field that was right-clicked. */
export function FieldMenu() {
  const [opened, setOpened] = useState<Opened | null>(null);
  const [close] = useState(() => () => setOpened(null));
  useEffect(() => {
    if (!hasOwnFieldMenu()) return;
    const open = (event: MouseEvent) => {
      if (!isTypingTarget(event.target) || (event.target as Field).disabled) return;
      event.stopPropagation();
      setOpened({ field: event.target as Field, x: event.clientX, y: event.clientY });
    };
    window.addEventListener("contextmenu", open, true);
    return () => window.removeEventListener("contextmenu", open, true);
  }, []);
  return opened && <Menu key={`${opened.x}:${opened.y}`} {...opened} onClose={close} />;
}
