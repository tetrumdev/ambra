import { useContext, useEffect, useRef, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { SongContextMenu } from "../utils/trackMenu";
import { useEscapeToClose } from "../hooks/useEscapeToClose";

export function TrackMenuBackdrop({ children, song, onClose }: {
  children: ReactNode;
  song: boolean;
  onClose: () => void;
}) {
  const combinedMenu = useContext(SongContextMenu);
  const allowRightClick = song && combinedMenu;
  const backdrop = useRef<HTMLDivElement>(null);
  useEscapeToClose(true, onClose);

  useEffect(() => {
    if (!allowRightClick) return;

    function handleOutside(event: MouseEvent) {
      if (!backdrop.current || event.composedPath().includes(backdrop.current)) return;
      if (event.type === "contextmenu") {
        // Unmount the old menu before the clicked song opens a fresh one.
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
  }, [allowRightClick, onClose]);

  return <div ref={backdrop} id="trackMenuBackdrop" data-song-context-menu={allowRightClick || undefined}
    onClick={onClose}>{children}</div>;
}
