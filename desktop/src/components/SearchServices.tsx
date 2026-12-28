import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import type { SearchProvider } from "../api/server";
import { useEscapeToClose } from "../hooks/useEscapeToClose";
import { isUnmodifiedKey, moveTabFocus } from "../utils/keyboard";
import { motion } from "../utils/motion";

export type SearchService = { value: SearchProvider; label: string; icon: string };

type SearchServicesProps = {
  value: SearchProvider;
  services: SearchService[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (value: SearchProvider) => void;
};

/**
 * The services in one row inside the search bar. Closed, the bar shows only the chosen one; opened,
 * that one stays put under the pointer and the others come out beside it. Choosing another slides
 * the row along until it rests in the same place.
 */
export function SearchServices({ value, services, open, onOpenChange, onChange }: SearchServicesProps) {
  const row = useRef<HTMLDivElement>(null);
  // The service at the row's end, held from opening until the row has closed, so none change places in view.
  const [held, setHeld] = useState<SearchProvider | null>(null);
  if (open && held === null) setHeld(value);
  useEffect(() => {
    if (open || held === null) return;
    const settled = setTimeout(() => setHeld(null), motion.snappy.duration);
    return () => clearTimeout(settled);
  }, [open, held]);
  const last = held ?? value;
  const order = [...services.filter(service => service.value !== last), ...services.filter(service => service.value === last)];
  const chosen = () => row.current?.querySelector<HTMLButtonElement>("[aria-pressed='true']") ?? null;
  const close = () => {
    if (row.current?.contains(document.activeElement)) chosen()?.focus({ preventScroll: true });
    onOpenChange(false);
  };
  useEscapeToClose(open, close);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: Event) => {
      if (event.target && !row.current?.contains(event.target as Node)) onOpenChange(false);
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
    };
  }, [open, onOpenChange]);

  const handleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (open && event.key === "Tab") {
      const from = chosen();
      close();
      moveTabFocus(event.nativeEvent, from);
      return;
    }
    const pressed = (...codes: string[]) => codes.some(code => isUnmodifiedKey(event, code));
    const back = pressed("ArrowLeft", "ArrowUp");
    if (!back && !pressed("ArrowRight", "ArrowDown") && !(open && pressed("Home", "End"))) return;
    event.preventDefault();
    event.stopPropagation();
    if (!open) {
      onOpenChange(true);
      return;
    }
    const placed = event.currentTarget.querySelectorAll("button");
    const buttons = order.map(service => placed[services.indexOf(service)]);
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = pressed("Home") ? 0 : pressed("End") ? buttons.length - 1 : (at + (back ? -1 : 1) + buttons.length) % buttons.length;
    buttons[next].focus();
  };

  return (
    <div ref={row} className="searchServices" role="group" aria-label="Search service"
      data-open={open || undefined} data-moving={held !== null || undefined}
      style={{ "--service-index": order.findIndex(service => service.value === value) } as CSSProperties}
      // Keeps focus in the field, so typing carries on after choosing.
      onPointerDown={event => event.preventDefault()} onKeyDown={handleKey}>
      <div className="searchServiceRow">
        <span className="searchServiceMarker" aria-hidden="true" />
        {services.map(service => {
          const current = service.value === value;
          return (
            <button key={service.value} type="button" className="searchService" aria-pressed={current}
              aria-expanded={current ? open : undefined} aria-label={current ? `Search service: ${service.label}` : service.label}
              // Placed by style: moving the button itself would drop its focus.
              style={service.value === last ? { order: 1 } : undefined}
              data-tooltip={service.label} inert={!open && !current} tabIndex={current ? 0 : -1}
              onClick={() => {
                onOpenChange(current && !open);
                if (!current) onChange(service.value);
              }}>
              <img src={service.icon} alt="" />
            </button>
          );
        })}
      </div>
    </div>
  );
}
