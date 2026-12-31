import { useFadeOutOnUnmount } from "../hooks/useFadeOutOnUnmount";
import { createPortal } from "react-dom";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { useEscapeToClose } from "../hooks/useEscapeToClose";

type AudioControlsMenuProps = {
  anchor: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
  onClose: () => void;
  label?: string;
  /** Which edge of the anchor the panel lines up with. */
  align?: "right" | "center";
  className?: string;
};

export function AudioControlsMenu({
  anchor,
  children,
  onClose,
  label = "Audio controls",
  align = "right",
  className,
}: AudioControlsMenuProps) {
  const panel = useRef<HTMLDivElement>(null);
  useFadeOutOnUnmount(panel);
  useEscapeToClose(true, onClose);
  // Measured before the first paint, so nothing has to hide meanwhile: visibility fades here, and a panel still
  // fading in cannot take focus.
  const [layout, setLayout] = useState<{
    position: { left: number; bottom: number; maxHeight: number };
    backdropClip: string;
  }>();

  useLayoutEffect(() => {
    const anchorElement = anchor.current;
    const panelElement = panel.current;
    if (!anchorElement || !panelElement) return;

    const reposition = () => {
      const anchorBounds = anchorElement.getBoundingClientRect();
      const width = panelElement.offsetWidth;
      const left = Math.max(
        4,
        Math.min(
          align === "center"
            ? anchorBounds.left + anchorBounds.width / 2 - width / 2
            : anchorBounds.right - width,
          window.innerWidth - width - 4,
        ),
      );
      // Keep the bottom edge anchored while the contents resize or animate.
      const bottom = Math.max(4, window.innerHeight - anchorBounds.top + 10);
      const maxHeight = Math.max(0, window.innerHeight - bottom - 4);
      // Cut the anchor out of the backdrop so it still receives native press feedback.
      const { left: x1, top: y1, right: x2, bottom: y2 } = anchorBounds;
      const backdropClip = `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0,
        ${x1}px ${y1}px, ${x2}px ${y1}px, ${x2}px ${y2}px, ${x1}px ${y2}px, ${x1}px ${y1}px)`;
      setLayout((current) =>
        current?.position.left === left && current.position.bottom === bottom
          && current.position.maxHeight === maxHeight && current.backdropClip === backdropClip
          ? current
          : { position: { left, bottom, maxHeight }, backdropClip },
      );
    };

    reposition();
    const observer = new ResizeObserver(reposition);
    observer.observe(panelElement);
    observer.observe(anchorElement);
    window.addEventListener("resize", reposition);
    // Opened while the anchor was still sliding into place, as Big Screen's progress bar does.
    document.addEventListener("transitionend", reposition);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", reposition);
      document.removeEventListener("transitionend", reposition);
    };
  }, [anchor, align]);

  const positioned = layout !== undefined;
  useLayoutEffect(() => {
    if (!positioned) return;
    // With nothing to operate, the panel itself takes focus so Escape still closes it.
    const surface = panel.current;
    const selected = surface?.querySelector<HTMLElement>('.audioPanelSelector [aria-checked="true"]')
      ?? surface?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]:not(:disabled, [inert] *)');
    const firstControl = surface?.querySelector<HTMLElement>(":is(button, input):not(:disabled, [inert] *)");
    (selected ?? firstControl ?? surface)?.focus();
  }, [positioned]);

  useEffect(() => {
    const trigger = anchor.current;
    return () => {
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [anchor]);

  return createPortal(
    <div
      className="clickMenuBackdrop"
      data-click-menu-backdrop
    >
      <div className="clickMenuDismiss" style={{ clipPath: layout?.backdropClip }} onClick={onClose} onContextMenu={onClose} />
      <div
        ref={panel}
        className={className ? `devAudioControls uiMenu uiMenuPopup ${className}` : "devAudioControls uiMenu uiMenuPopup"}
        role="dialog"
        aria-label={label}
        tabIndex={-1}
        style={{
          ...layout?.position,
          transformOrigin: align === "center" ? "center bottom" : "right bottom",
        }}
        onClick={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
