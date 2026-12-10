import type { SVGProps } from "react";

/** The icon pack's download arrow, turned to point left; flip it with CSS for forward. Its stroke keeps
    the pack's on-screen weight at the small sizes chrome draws it. */
export function ArrowIcon({ shaftClassName, ...props }: SVGProps<SVGSVGElement> & { shaftClassName?: string }) {
  return (
    <svg viewBox="0 0 137.86 137.86" fill="none" stroke="currentColor" strokeWidth="1.3"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>
      <path d="M66.02 34.38 31.46 68.93l34.56 34.55" vectorEffect="non-scaling-stroke" />
      <path className={shaftClassName} d="M31.46 68.93h86.72" pathLength={1} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
