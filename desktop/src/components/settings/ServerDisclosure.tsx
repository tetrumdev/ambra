import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { DropdownChevron } from "../../design-system/DropdownChevron";

/**
 * A settings section that slides open and shut. Its frame always follows the height of what is
 * inside, so contents that load after opening grow into place instead of popping in.
 */
export function ServerDisclosure({ title, children, onOpenChange, className = "" }: {
  title: ReactNode;
  children: ReactNode;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const changed = useRef(onOpenChange);
  changed.current = onOpenChange;
  const mounted = useRef(false);
  useLayoutEffect(() => {
    const box = frame.current;
    const content = body.current;
    if (!box || !content) return;
    const fit = () => { box.style.height = `${open ? content.offsetHeight : 0}px`; };
    // A section sliding inside this one already moves smoothly: follow it frame by frame.
    const follow = () => {
      const nested = content.getAnimations({ subtree: true })
        .some(animation => animation instanceof CSSTransition && animation.transitionProperty === "height");
      if (!nested) return fit();
      box.style.transition = "none";
      fit();
      void box.offsetHeight;
      box.style.transition = "";
    };
    fit();
    if (!mounted.current) { mounted.current = true; return; }
    if (open) {
      changed.current?.(true);
      const resized = new ResizeObserver(follow);
      resized.observe(content);
      return () => resized.disconnect();
    }
    // Contents keep showing what they had until they are out of sight.
    let current = true;
    void getComputedStyle(box).height;
    void Promise.all(box.getAnimations().map(animation => animation.finished))
      .then(() => { if (current) changed.current?.(false); }, () => {});
    return () => { current = false; };
  }, [open]);
  return <div className={`serverSettingsDisclosure ${className}`} data-open={open || undefined}>
    <button type="button" className="serverDisclosureSummary" aria-expanded={open} aria-controls={id}
      onClick={() => setOpen(value => !value)}>{title}<DropdownChevron /></button>
    <div ref={frame} id={id} className="serverDisclosureFrame" inert={!open}>
      <div ref={body} className="serverDisclosureBody">{children}</div>
    </div>
  </div>;
}
