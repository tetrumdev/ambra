import { useFadeOutOnUnmount } from "../hooks/useFadeOutOnUnmount";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useEscapeToClose } from "../hooks/useEscapeToClose";
import { useLens } from "../hooks/useLens";
import { moveTabFocus } from "../utils/keyboard";
import { DropdownChevron } from "./DropdownChevron";
import { moveMenuFocus } from "./menuNavigation";
import "./controls.css";

export type DropdownOption<Value extends string> = { value: Value; label: string; icon?: string };

type DropdownProps<Value extends string> = {
  label: string;
  value: Value;
  options: readonly DropdownOption<Value>[];
  onChange: (value: Value) => void;
  disabled?: boolean;
  className?: string;
  iconOnly?: boolean;
};

// Allow brief excursions across the menu edge before returning to the selected row.
const HIGHLIGHT_RETURN_DELAY_MS = 180;

function positionMenu(trigger: HTMLButtonElement, menu: HTMLDivElement) {
  const gap = 6;
  const edge = 12;
  const bounds = trigger.getBoundingClientRect();
  menu.style.minWidth = `${Math.min(bounds.width, window.innerWidth - 2 * edge)}px`;
  const above = bounds.top - gap - edge;
  const below = window.innerHeight - bounds.bottom - gap - edge;
  const height = menu.scrollHeight + menu.offsetHeight - menu.clientHeight;
  const opensBelow = height <= below || below >= above;
  menu.style.maxHeight = `${Math.max(0, opensBelow ? below : above)}px`;
  menu.style.left = `${Math.max(edge, Math.min(bounds.right, window.innerWidth - edge) - menu.offsetWidth)}px`;
  menu.style.top = `${opensBelow ? bounds.bottom + gap : bounds.top - gap - menu.offsetHeight}px`;
  menu.style.transformOrigin = opensBelow ? "top right" : "bottom right";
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

export function Dropdown<Value extends string>({ label, value, options, onChange, disabled = false, className, iconOnly }: DropdownProps<Value>) {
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
    if (!iconOnly && expanded && trigger.current && menu.current) positionMenu(trigger.current, menu.current);
  });

  // An icon-only menu unfolds in place from its trigger, to the height of its options.
  const rail = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (rail.current && menu.current) rail.current.style.height = `${expanded ? menu.current.offsetHeight : 0}px`;
  }, [expanded, options.length]);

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

  // The highlight rests on the chosen option and glides to whichever one the pointer or focus is on.
  const { lens } = useLens('[aria-checked="true"]', ".uiMenuOption", menu, HIGHLIGHT_RETURN_DELAY_MS);
  // An icon-only trigger already shows the chosen option, so its menu offers only the others.
  const items = options.filter(option => !iconOnly || option.value !== value).map(option => (
    <button key={option.value} type="button" className="uiMenuOption" role="menuitemradio"
      aria-label={iconOnly ? option.label : undefined} data-tooltip={iconOnly ? option.label : undefined}
      aria-checked={value === option.value} tabIndex={-1} onClick={() => {
        close();
        if (value !== option.value) onChange(option.value);
      }}>
      {iconOnly ? <img className="dropdownIcon" src={option.icon} alt="" /> : <>
        {option.icon ? <img className="dropdownMark" src={option.icon} alt="" /> : <span className="uiMenuCheck" aria-hidden="true" />}
        <span className="dropdownOptionLabel">{option.label}</span>
      </>}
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
      <button ref={trigger} type="button" className="uiField dropdownTrigger" disabled={disabled}
        aria-label={`${label}: ${selectedLabel}`} aria-haspopup="menu" aria-expanded={expanded}
        aria-controls={expanded ? id : undefined} data-tooltip={iconOnly ? selectedLabel : undefined}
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
        {iconOnly && selected?.icon ? <img className="dropdownIcon" src={selected.icon} alt="" />
          : <>
            {selected?.icon && <img className="dropdownMark" src={selected.icon} alt="" />}
            <span className="dropdownValue">{selectedLabel}</span>
            <DropdownChevron />
          </>}
      </button>
      {iconOnly ? (
        <div ref={rail} className="dropdownRail" inert={!expanded} data-open={expanded || undefined}
          data-instant={instant.current || undefined}>
          <div ref={menu} id={id} role="menu" aria-label={label} className="dropdownMenu">
            <span ref={lens} className="uiLens" aria-hidden="true" />
            {items}
          </div>
        </div>
      ) : expanded && (
        <DropdownMenu menu={menu} trigger={trigger} id={id} label={label} instant={instant.current}>
          <span ref={lens} className="uiLens" aria-hidden="true" />
          {items}
        </DropdownMenu>
      )}
    </div>
  );
}
