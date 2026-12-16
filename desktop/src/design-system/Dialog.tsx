import { useRef, type ComponentPropsWithRef, type MouseEvent } from "react";
import "./controls.css";

type DialogProps = Omit<ComponentPropsWithRef<"dialog">, "onCancel"> & {
  onDismiss: () => void;
};

// The backdrop belongs to the dialog element, so only the click position tells it apart from the dialog's own padding.
function outside(event: MouseEvent) {
  const rect = event.currentTarget.getBoundingClientRect();
  return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
}

/** A modal that Escape and a click on its backdrop both dismiss. */
export function Dialog({ className, onDismiss, onPointerDown, onClick, ...props }: DialogProps) {
  // Both press and release must land on the backdrop, so a text drag that ends outside doesn't close it.
  const pressedBackdrop = useRef(false);
  return (
    <dialog
      {...props}
      className={className ? `uiDialog ${className}` : "uiDialog"}
      onCancel={event => {
        event.preventDefault();
        onDismiss();
      }}
      onPointerDown={event => {
        pressedBackdrop.current = event.target === event.currentTarget && outside(event);
        onPointerDown?.(event);
      }}
      onClick={event => {
        if (pressedBackdrop.current && event.target === event.currentTarget && outside(event)) onDismiss();
        else onClick?.(event);
      }}
    />
  );
}

/** The corner × every informational dialog closes with. */
export function DialogCloseButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="uiDialogX" aria-label="Close" onClick={onClick}>
      <img src="/x.svg" alt="" />
    </button>
  );
}
