import { startTransition, useEffect, useState } from "react";
import { appSettled } from "./arrivalOrder";

/** Between one step and the next, so frames and touches get through: slower while the page isn't the one in front. */
const STEP_MS = 50;
const HIDDEN_STEP_MS = 150;

/**
 * How many of a long page's `count` parts to build so far: `first` at once, then `step` more at a
 * time once the app has come in. Built all together, they held the screen up for most of a second.
 */
export function useGradual(count: number, first: number, step: number, front = false) {
  const [built, setBuilt] = useState(first);
  useEffect(() => {
    if (built >= count) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void appSettled.then(() => { if (live) timer = setTimeout(() => startTransition(() => setBuilt(built + step)), front ? STEP_MS : HIDDEN_STEP_MS); });
    return () => { live = false; clearTimeout(timer); };
  }, [built, count, step, front]);
  return Math.min(built, count);
}
