import { Dialog, DialogCloseButton } from "../design-system/Dialog";
import { useEffect, useRef, type ReactNode } from "react";
import { closeDialog, openDialog } from "../utils/dialogs";
import "./Credits.css";


export function AboutDialog({ title, subtitle, open, onClose, children }: {
  title: string;
  subtitle?: string;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open) openDialog(dialog.current);
    else closeDialog(dialog.current);
  }, [open]);

  return <Dialog ref={dialog} className="creditsDialog aboutDialog" aria-label={`About ${title}`}
    onDismiss={onClose} onKeyDown={event => event.stopPropagation()}>
    <DialogCloseButton onClick={onClose} />
    <div className="uiDialogContent">
      <div><h2>About</h2><p>{title}{subtitle ? ` · ${subtitle}` : ""}</p></div>
      <div className="creditsScroll aboutContent">{children}</div>
    </div>
  </Dialog>;
}
