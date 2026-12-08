import { useId, useLayoutEffect, useRef } from "react";
import { Dialog } from "../../design-system/Dialog";
import { openDialog } from "../../utils/dialogs";

export type ServerConfirmation = { title: string; description: string; confirm: string; run: () => void };

export function ServerActionDialog({ confirmation, onDismiss }: {
  confirmation: ServerConfirmation;
  onDismiss: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const description = useId();
  useLayoutEffect(() => { openDialog(dialog.current); }, []);
  const close = () => { dialog.current?.close(); onDismiss(); };
  return <Dialog ref={dialog} className="serverActionDialog" aria-labelledby={heading} aria-describedby={description} onDismiss={close}>
    <h2 className="uiSectionTitle" id={heading}>{confirmation.title}</h2>
    <p id={description}>{confirmation.description}</p>
    <div className="settingsActions">
      <button type="button" className="uiButton" autoFocus onClick={close}>Cancel</button>
      <button type="button" className="uiButton uiButtonPrimary" onClick={() => { close(); confirmation.run(); }}>{confirmation.confirm}</button>
    </div>
  </Dialog>;
}
