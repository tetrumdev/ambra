import { useFadeOutOnUnmount } from "../hooks/useFadeOutOnUnmount";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useEscapeToClose } from "../hooks/useEscapeToClose";
import { moveTabFocus } from "../utils/keyboard";
import { moveMenuFocus } from "./menuNavigation";
import "./DropdownChevron.css";
import "./controls.css";

export type DropdownOption<Value extends string> = { value: Value; label: string; icon?: string };

type DropdownProps<Value extends string> = {
  label: string;
  value: Value;
  options: readonly DropdownOption<Value>[];
  onChange: (value: Value) => void;
  disabled?: boolean;
  className?: string;
};

function positionMenu(trigger: HTMLButtonElement, menu: HTMLDivElement) {
  const gap = 6;
  const edge = 12;
  const bounds = trigger.getBoundingClientRect();
  menu.style.minWidth = `${Math.min(Math.max(bounds.width, 160), window.innerWidth - 2 * edge)}px`;
  const above = bounds.top - gap - edge;
  const below = window.innerHeight - bounds.bottom - gap - edge;
  const height = menu.scrollHeight + menu.offsetHeight - menu.clientHeight;
  const opensBelow = height <= below || below >= above;
  menu.style.maxHeight = `${Math.max(0, opensBelow ? below : above)}px`;
  // Opens toward the middle of the window, so it never hangs back over what the button follows.
  const left = bounds.left + bounds.right < window.innerWidth ? bounds.left : bounds.right - menu.offsetWidth;
  menu.style.left = `${Math.max(edge, Math.min(left, window.innerWidth - edge - menu.offsetWidth))}px`;
  menu.style.top = `${opensBelow ? bounds.bottom + gap : bounds.top - gap - menu.offsetHeight}px`;
  menu.toggleAttribute("data-above", !opensBelow);
}

function DropdownMenu({ menu, trigger, id, label, instant, children }: {
  menu: RefObject<HTMLDivElement | null>;
  trigger: RefObject<HTMLButtonElement | null>;
  id: string;
  label: string;
  instant: boolean;
  children: ReactNode;
}) {
  useFadeOutOnUnmount(menu);
  useLayoutEffect(() => {
    const button = trigger.current;
    const popup = menu.current;
    if (!button || !popup) return;
    // Keep the dropdown above scrolling views and modal dialogs.
    popup.showPopover?.();
    const place = () => positionMenu(button, popup);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      if (popup.isConnected) popup.hidePopover?.();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [menu, trigger]);
  return (
    <div ref={menu} id={id} popover="manual" className="dropdownMenu uiMenu uiMenuPopup" role="menu" aria-label={label}
      data-instant={instant || undefined}>
      {children}
    </div>
  );
}

export function Dropdown<Value extends string>({ label, value, options, onChange, disabled = false, className }: DropdownProps<Value>) {
  const id = useId();
  const control = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const instant = useRef(false);
  const [open, setOpen] = useState(false);
  const expanded = open && !disabled;
  const selected = options.find(option => option.value === value);
  const selectedLabel = selected?.label ?? "None";
  const close = () => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };
  useEscapeToClose(expanded, close);

  useLayoutEffect(() => {
    if (expanded && trigger.current && menu.current) positionMenu(trigger.current, menu.current);
  });

  useLayoutEffect(() => {
    if (!expanded || !menu.current) return;
    const option = menu.current.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? menu.current.querySelector("button");
    option?.focus();
  }, [expanded, value]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  useEffect(() => {
    if (!expanded) return;
    // WebKit can blur an option without focusing the trigger when the trigger is clicked.
    const dismissOutside = (event: Event) => {
      if (event.target && !control.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
    };
  }, [expanded]);

  const items = options.map(option => (
    <button key={option.value} type="button" className="uiMenuOption" role="menuitemradio"
      aria-checked={value === option.value} tabIndex={-1} onClick={() => {
        close();
        if (value !== option.value) onChange(option.value);
      }}>
      {option.icon && <img className="dropdownMark" src={option.icon} alt="" />}
      {!option.icon && <span className="uiMenuCheck" aria-hidden="true" />}
      <span className="dropdownOptionLabel">{option.label}</span>
      {option.icon && <span className="uiMenuCheck" aria-hidden="true" />}
    </button>
  ));

  return (
    <div className={className ? `dropdown ${className}` : "dropdown"} ref={control}
      onKeyDown={event => {
        if (expanded && event.key === "Tab") {
          close();
          moveTabFocus(event.nativeEvent, trigger.current);
          return;
        }
        const arrow = event.key === "ArrowDown" || event.key === "ArrowUp";
        if (disabled || (!arrow && (!expanded || (event.key !== "Home" && event.key !== "End")))) return;
        if (!expanded) {
          event.preventDefault();
          event.stopPropagation();
          instant.current = true;
          setOpen(true);
          return;
        }
        moveMenuFocus(event, ".uiMenuOption");
      }}>
      <button ref={trigger} type="button" className="uiButton dropdownTrigger" disabled={disabled}
        aria-label={`${label}: ${selectedLabel}`} aria-haspopup="menu" aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        onMouseDown={event => {
          if (expanded && event.button === 0) event.preventDefault();
        }}
        onClick={event => {
          if (expanded) close();
          else {
            instant.current = event.detail === 0;
            setOpen(true);
          }
        }}>
        {selected?.icon && <img className="dropdownMark" src={selected.icon} alt="" />}
        <span className="dropdownValue">{selectedLabel}</span>
        <svg className="dropdownArrows" viewBox="0 0 8 14" fill="none" stroke="currentColor" strokeWidth="1.4"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M1 5 4 2l3 3M1 9l3 3 3-3" />
        </svg>
      </button>
      {expanded && (
        <DropdownMenu menu={menu} trigger={trigger} id={id} label={label} instant={instant.current}>
          {items}
        </DropdownMenu>
      )}
    </div>
  );
}
