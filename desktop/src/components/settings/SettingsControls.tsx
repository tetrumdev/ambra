import { useFadeOutOnUnmount } from "../../hooks/useFadeOutOnUnmount";
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useEscapeToClose } from "../../hooks/useEscapeToClose";
import { IconButton } from "../../design-system/IconButton";
import { useLens } from "../../hooks/useLens";
import { announceShortcut } from "../../utils/shortcuts";

/**
 * One setting: its name on the left, its control on the right. `hint` is a short status shown
 * under the name (a version, an address); `help` explains the setting, behind a question mark.
 * Settings search reads all of it, and `keywords`: other names people know the setting by.
 */
export function SettingRow({ label, hint, help, keywords, children }: { label: string; hint?: ReactNode; help?: ReactNode; keywords?: string; children: ReactNode }) {
  const hintId = useId();
  return <div className="settingRow" data-help={typeof help === "string" ? help : undefined} data-keywords={keywords}>
    <div className="settingRowText">
      <span className="settingRowLabel">
        <span>{label}</span>{help && <Help topic={label}>{help}</Help>}
      </span>
      {hint && <span className="settingRowHint" id={hintId}>{hint}</span>}
    </div>
    <div className="settingRowControl" aria-describedby={hint ? hintId : undefined}>{children}</div>
  </div>;
}

/**
 * A question mark beside a setting or heading opens its explanation.
 */
export function Help({ topic, children }: { topic: string; children: ReactNode }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const instant = useRef(false);
  return <>
    <button ref={button} type="button" className="settingsHelp" aria-label={`About ${topic}`} aria-haspopup="dialog"
      aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={event => { event.stopPropagation(); instant.current = event.detail === 0; setOpen(current => !current); }}>?</button>
    {open && <HelpPopover id={id} anchor={button} topic={topic} instant={instant.current} onClose={() => { setOpen(false); button.current?.focus(); }}>{children}</HelpPopover>}
  </>;
}

function HelpPopover({ id, anchor, topic, instant, onClose, children }: { id: string; anchor: RefObject<HTMLButtonElement | null>; topic: string; instant: boolean; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  useFadeOutOnUnmount(panel);
  useEscapeToClose(true, onClose);
  const [position, setPosition] = useState<{ left: number; top: number; origin: string } | null>(null);
  useLayoutEffect(() => {
    const mark = anchor.current;
    const element = panel.current;
    if (!mark || !element) return;
    const place = () => {
      const at = mark.getBoundingClientRect();
      const { offsetWidth, offsetHeight } = element;
      const left = Math.max(8, Math.min(at.left - 14, window.innerWidth - offsetWidth - 8));
      // Below the mark, or above it where the window ends first.
      const below = at.bottom + 8;
      const above = below + offsetHeight > window.innerHeight - 8;
      const top = above ? Math.max(8, at.top - offsetHeight - 8) : below;
      const origin = `${at.left + at.width / 2 - left}px ${above ? "bottom" : "top"}`;
      setPosition(current => current?.left === left && current.top === top && current.origin === origin ? current : { left, top, origin });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor]);
  const positioned = position !== null;
  useLayoutEffect(() => {
    if (positioned) panel.current?.focus();
  }, [positioned]);
  return createPortal(
    <div className="settingsHelpBackdrop" onClick={onClose}>
      <div ref={panel} id={id} className="settingsHelpPanel uiMenu" role="dialog" aria-label={topic} tabIndex={-1} data-instant={instant || undefined}
        style={{ left: position?.left ?? 0, top: position?.top ?? 0, transformOrigin: position?.origin, visibility: position ? "visible" : "hidden" }}
        onClick={event => event.stopPropagation()}>
        <header>
          <strong>{topic}</strong>
          <IconButton icon="/x.svg" label="Close help" onClick={onClose} />
        </header>
        <div className="settingsHelpText">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

export function Toggle({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }) {
  return <input type="checkbox" role="switch" className="settingsToggle" aria-label={label} checked={checked} disabled={disabled}
    onChange={event => onChange(event.currentTarget.checked)} />;
}

/** Whether a number field holds a number it accepts; if not, says what it does. */
export function acceptsNumber(input: HTMLInputElement) {
  if (input.checkValidity()) return true;
  announceShortcut(input.validity.rangeUnderflow || input.validity.rangeOverflow || input.validity.valueMissing
    ? `Enter a number from ${input.min} to ${input.max}` : `Enter a multiple of ${input.step}`);
  return false;
}

/** A few mutually exclusive choices, shown side by side like the player's own pills. */
export function Segmented<T extends string>({ label, value, options, disabled, onChange }: {
  label: string; value: T; options: { value: T; label: string }[]; disabled?: boolean; onChange: (value: T) => void;
}) {
  // Left and Right move the choice, as in any radio group.
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const index = options.findIndex(option => option.value === value);
    const next = options[(index + (event.key === "ArrowRight" ? 1 : options.length - 1)) % options.length];
    onChange(next.value);
    (event.currentTarget.querySelector(`[data-value="${next.value}"]`) as HTMLElement | null)?.focus();
  };
  const { group, lens } = useLens<HTMLDivElement>('[aria-checked="true"]');
  return <div ref={group} className="settingsSegmented uiLensGroup" role="radiogroup" aria-label={label} onKeyDown={move}>
    <span ref={lens} className="uiLens" aria-hidden="true" />
    {options.map(option => <button key={option.value} type="button" role="radio" data-value={option.value}
      aria-checked={option.value === value} tabIndex={option.value === value ? 0 : -1} disabled={disabled}
      onClick={() => onChange(option.value)}>{option.label}</button>)}
  </div>;
}
