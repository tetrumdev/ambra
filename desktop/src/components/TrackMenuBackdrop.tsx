import { useEffect, useRef, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useEscapeToClose } from "../hooks/useEscapeToClose";

export function TrackMenuBackdrop({ children, onClose }: {
  children: ReactNode;
  onClose: () => void;
}) {
  const backdrop = useRef<HTMLDivElement>(null);
  useEscapeToClose(true, onClose);

  useEffect(() => {
    function handleOutside(event: MouseEvent) {
      if (!backdrop.current || event.composedPath().includes(backdrop.current)) return;
      if (event.type === "contextmenu") {
        // Unmount the old menu before whatever was clicked opens a fresh one.
        backdrop.current.dataset.menuReplacing = "";
        flushSync(onClose);
        return;
      }
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.type === "click") onClose();
    }

    document.addEventListener("pointerdown", handleOutside, true);
    document.addEventListener("click", handleOutside, true);
    document.addEventListener("contextmenu", handleOutside, true);
    return () => {
      document.removeEventListener("pointerdown", handleOutside, true);
      document.removeEventListener("click", handleOutside, true);
      document.removeEventListener("contextmenu", handleOutside, true);
    };
  }, [onClose]);

  return <div ref={backdrop} id="trackMenuBackdrop" onClick={onClose}>{children}</div>;
}
