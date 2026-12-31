import { expressiveMotion } from "./motion";
import { lowGraphics } from "./graphicsTier";
import { reducedMotion } from "./reducedMotion";

/**
 * The copy of a row carried under the pointer while it's reordered. It lifts off the list and
 * draws in to a card of just its cover and title, grown a size, the rest of the row fading as its
 * right edge passes over them; set down, it widens back out over its slot and they return in turn.
 */
export type Ghost = {
  /** Keeps the card under the pointer. */
  follow(x: number, y: number): void;
  /** Widens back out over `target` (the row's slot on screen), then goes; with no slot it fades. */
  land(target: DOMRect | null, done: () => void): void;
  /** Ends a landing at once (its row is wanted again), or just goes. */
  finish(): void;
  /**
   * A song merging into it from below (`size` in px): its lower edge sucks in, then pops back
   * out to its size, like a drop taking in another.
   */
  gulp(size: number): void;
  remove(): void;
};

/** How much the card's cover and title grow. */
const GROW = 1.1;
/** How much taller the card stands than the row: just enough to read as lifted. */
const TALLER = 1.06;
const PAD = 14;
const GAP = 12;
/** The widest a card's title runs before it truncates. */
const TITLE_MAX = 300;
const LIFT_MS = 240;
export const LAND_MS = 200;
export const LAND_DIP = 0.02;
export const PHONE_ROW_WIDTH = 400;
/** Pieces the card ends up covering (left of its right edge) fade over this first part of the shrink. */
const EARLY = 0.35;
/** Speeds (px/s) at which the stretch is most of the way to its limit; it eases off well before. */
const SWEEP_X = 1800;
const SWEEP_Y = 1100;

type Piece = {
  el: HTMLElement;
  left: number;
  top: number;
  width: number;
  height: number;
  kind: "cover" | "title" | "other";
};

const clamp = (value: number) => Math.min(1, Math.max(0, value));
const lerp = (from: number, to: number, t: number) => from + (to - from) * t;
/** The set-down curve, mobile's `Easing.out(Easing.cubic)`: it moves at once and eases into its slot. */
const ease = (t: number) => 1 - (1 - t) ** 3;

// The clone leaves its list. Preserve its appearance without serializing hundreds
// of unrelated computed properties per node on the first pointer move.
const pieceStyles = [
  "display", "position", "box-sizing", "width", "height", "min-width", "max-width",
  "margin", "padding", "border", "border-radius", "background-color", "box-shadow",
  "font", "font-variation-settings", "letter-spacing", "color", "text-align",
  "text-overflow", "white-space", "overflow", "opacity", "visibility", "vertical-align",
  "flex", "flex-direction", "align-items", "justify-content", "gap", "grid-template-columns",
  "object-fit", "filter", "fill", "stroke", "stroke-width", "transform", "scale", "translate",
];

function freeze(source: Element, clone: HTMLElement) {
  const computed = getComputedStyle(source);
  for (const name of pieceStyles) {
    const value = computed.getPropertyValue(name);
    if (value) clone.style.setProperty(name, value);
  }
  clone.style.transition = "none";
  clone.style.animation = "none";
  clone.removeAttribute("id");
  clone.removeAttribute("data-track-id");
  clone.removeAttribute("data-virtual-item");
  clone.removeAttribute("data-tooltip");
}

function freezeDeep(source: Element, clone: HTMLElement) {
  freeze(source, clone);
  const sources = source.querySelectorAll("*");
  const clones = clone.querySelectorAll<HTMLElement>("*");
  sources.forEach((element, index) => {
    if (clones[index]) freeze(element, clones[index]);
  });
}

/** How wide a piece runs with all its content (title, badge, provider mark) and no truncation. */
function naturalWidth(el: HTMLElement) {
  const width = el.style.width;
  el.style.width = "max-content";
  const natural = el.getBoundingClientRect().width;
  el.style.width = width;
  return natural;
}

export function liftRow(
  row: HTMLElement,
  pointerX: number,
  pointerY: number,
  stacked = false,
): Ghost {
  const rect = row.getBoundingClientRect();
  const width = rect.width;
  const height = rect.height;
  const { backgroundColor: background, borderTopLeftRadius } = getComputedStyle(row);
  const rowRadius = parseFloat(borderTopLeftRadius) || 0;
  const root = row.cloneNode(false) as HTMLElement;
  const stack = stacked ? document.createElement("div") : null;
  if (stack) {
    stack.setAttribute("aria-hidden", "true");
    Object.assign(stack.style, {
      position: "fixed",
      left: "0",
      top: "0",
      margin: "0",
      padding: "0",
      border: "1px solid rgb(255 255 255 / 0.14)",
      display: "block",
      pointerEvents: "none",
      zIndex: "999",
      boxSizing: "border-box",
      opacity: "0",
      visibility: "visible",
      transformOrigin: "50% 50%",
      background: "rgb(var(--drag-card-rgb) / 0.3)",
      backdropFilter: "blur(12px)",
      boxShadow: "0 8px 20px rgb(0 0 0 / 0.25)",
    });
    stack.style.setProperty("-webkit-backdrop-filter", "blur(12px)");
  }
  freeze(row, root);
  root.style.willChange = "transform";
  Object.assign(root.style, {
    position: "fixed",
    left: "0",
    top: "0",
    margin: "0",
    padding: "0",
    border: "0",
    display: "block",
    overflow: "hidden",
    pointerEvents: "none",
    zIndex: "1000",
    boxSizing: "border-box",
    opacity: "1",
    visibility: "visible",
    transformOrigin: "50% 50%",
  });
  root.setAttribute("aria-hidden", "true");
  root.inert = true;

  const coverSource = row.querySelector<HTMLElement>(".coverImgContainer");
  const titleSource = row.querySelector<HTMLElement>(
    ".trackName, .sidebarPlaylistName",
  );
  const sources: HTMLElement[] = [];
  for (const child of Array.from(row.children) as HTMLElement[]) {
    // The cover shares a cell with the play button; each goes its own way.
    if (coverSource && child !== coverSource && child.contains(coverSource))
      sources.push(...(Array.from(child.children) as HTMLElement[]));
    else sources.push(child);
  }
  const pieces: Piece[] = sources
    // A bound song's line stays with the list (it shows in the row's slot), not on the copy.
    .filter((source) => source.getClientRects().length && !source.classList.contains("trackBinding"))
    .map((source) => {
      const box = source.getBoundingClientRect();
      const el = source.cloneNode(true) as HTMLElement;
      freezeDeep(source, el);
      Object.assign(el.style, {
        position: "absolute",
        margin: "0",
        boxSizing: "border-box",
        transformOrigin: "0 0",
        left: `${box.left - rect.left}px`,
        top: `${box.top - rect.top}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
      });
      // The title's text sizes to itself in the card, not to the column widths it was copied at.
      if (source === titleSource)
        for (const inner of el.querySelectorAll<HTMLElement>("*")) {
          if (inner instanceof SVGElement || inner instanceof HTMLImageElement)
            continue;
          inner.style.removeProperty("width");
          inner.style.removeProperty("inline-size");
        }
      root.appendChild(el);
      return {
        el,
        left: box.left - rect.left,
        top: box.top - rect.top,
        width: box.width,
        height: box.height,
        kind:
          source === coverSource
            ? "cover"
            : source === titleSource
              ? "title"
              : "other",
      };
    });

  // The card: cover and title side by side, grown, with room around them.
  const cover = pieces.find((piece) => piece.kind === "cover");
  const title = pieces.find((piece) => piece.kind === "title");
  const compactHeight = height * TALLER;
  // The cover sits as far in from the side as from the top and bottom.
  const inset = cover ? (compactHeight - cover.height * GROW) / 2 : PAD;
  const titleLeft = cover ? inset + cover.width * GROW + GAP : inset;
  if (stack) document.body.appendChild(stack);
  document.body.appendChild(root);
  // The card shows just the cover and the name: the service mark fades and closes up after the
  // name, so the card ends with its usual padding and nothing pops out of it.
  const marks = title
    ? Array.from(title.el.querySelectorAll<HTMLElement>(".providerIcon")).map(
        (el) => {
          const { width: markWidth } = el.getBoundingClientRect();
          const gap = parseFloat(getComputedStyle(title.el).columnGap) || 0;
          Object.assign(el.style, { flexShrink: "0", overflow: "hidden" });
          const style = getComputedStyle(el);
          return { el, width: markWidth, gap, left: parseFloat(style.marginLeft) || 0, right: parseFloat(style.marginRight) || 0 };
        },
      )
    : [];
  for (const mark of marks) mark.el.style.display = "none";
  const titleWidth = title ? Math.min(naturalWidth(title.el), TITLE_MAX) : 0;
  for (const mark of marks) mark.el.style.display = "";
  const compactWidth = Math.min(
    width,
    titleLeft + titleWidth * GROW + Math.max(inset, PAD) + 4,
  );
  const grabX = pointerX - rect.left;
  const grabY = pointerY - rect.top;
  // However it was grabbed, the card settles centred on the pointer.
  const compactGrabX = compactWidth / 2;
  const compactGrabY = compactHeight / 2;
  let lastPointer = { x: pointerX, y: pointerY };

  if (reducedMotion() || lowGraphics()) {
    Object.assign(root.style, {
      width: `${compactWidth}px`,
      height: `${compactHeight}px`,
      borderRadius: "18px",
      background: "rgb(var(--drag-card-rgb) / 96%)",
      backdropFilter: lowGraphics() ? "none" : "blur(12px)",
      boxShadow: "0 4px 16px rgb(0 0 0 / 45%)",
    });
    const stillFrost = lowGraphics() ? "none" : "blur(12px)";
    root.style.setProperty("-webkit-backdrop-filter", stillFrost);
    for (const piece of pieces) {
      if (piece.kind === "other") {
        piece.el.remove();
        continue;
      }
      piece.el.style.left = `${piece.kind === "cover" ? inset : titleLeft}px`;
      piece.el.style.top = `${(compactHeight - piece.height * GROW) / 2}px`;
      piece.el.style.scale = String(GROW);
      if (piece.kind === "title") piece.el.style.width = `${titleWidth}px`;
    }
    for (const mark of marks) mark.el.remove();
    if (stack) {
      Object.assign(stack.style, {
        width: `${compactWidth}px`,
        height: `${compactHeight}px`,
        borderRadius: "18px",
        opacity: "1",
        backgroundColor:
          "color-mix(in srgb, rgb(var(--drag-card-rgb) / 96%) 88%, black)",
        backdropFilter: stillFrost,
      });
      stack.style.setProperty("-webkit-backdrop-filter", stillFrost);
    }
    const follow = (x: number, y: number) => {
      root.style.transform = `translate(${x - compactGrabX}px, ${y - compactGrabY}px)`;
      if (stack)
        stack.style.transform = `translate(${x - compactGrabX}px, ${y - compactGrabY + 8}px) scale(0.95)`;
    };
    const remove = () => {
      root.remove();
      stack?.remove();
    };
    follow(pointerX, pointerY);
    return {
      follow,
      remove,
      finish: remove,
      gulp: () => {},
      land: (_target, done) => {
        remove();
        done();
      },
    };
  }

  /**
   * The draw-in runs on springs, a touch under-damped, rather than a fixed curve: the width leads,
   * the height catches up a beat later and overshoots, and the pieces trail the frame, so the row
   * pours itself into the card like liquid rather than resizing.
   */
  const width_ = { at: 0, speed: 0 };
  const height_ = { at: 0, speed: 0 };
  const pieces_ = { at: 0, speed: 0 };
  /** The pointer's speed, smoothed over a few frames so uneven pointer events don't jolt it. */
  const velocity = { x: 0, y: 0 };
  /**
   * How far it's stretched along each axis, chasing a saturating curve of the speed on loose,
   * under-damped springs: it gives easily at first and stiffens, and when the move stops it
   * overshoots into a squash before it settles, like jelly.
   */
  const stretchX = { at: 0, speed: 0 };
  const stretchY = { at: 0, speed: 0 };
  /** A slight swing about the pointer as it's swept sideways, on its own pendulum spring. */
  const tilt = { at: 0, speed: 0 };
  /** How far the corners bulge, followed smoothly so they never snap as the motion changes. */
  const bulge = { at: 0, speed: 0 };
  /** How far the lower edge is drawn in (negative), springing back (see gulp). */
  const swallow = { at: 0, speed: 0 };
  /** How far along the draw-in is, only ever moving one way, so the pieces it hides only fade. */
  let progress = 0;
  let x = rect.left;
  let y = rect.top;
  let pointer = { x: pointerX, y: pointerY };
  /** A brief swell as the row is picked up. */
  let pop = 1;
  let popX = 1;
  let landing: {
    from: { x: number; y: number };
    to: DOMRect | null;
    width: number;
    height: number;
    pieces: number;
    pop: number;
    start: number;
    done: () => void;
  } | null = null;
  const lifted = performance.now();
  let last = lifted;
  let frame = 0;

  function spring(
    value: { at: number; speed: number },
    target: number,
    stiffness: number,
    damping: number,
    dt: number,
  ) {
    // Bound the integration step even when a frame is late.
    const steps = Math.max(1, Math.ceil(dt * 120));
    const step = dt / steps;
    for (let i = 0; i < steps; i++) {
      value.speed += (stiffness * (target - value.at) - damping * value.speed) * step;
      value.at += value.speed * step;
    }
  }

  /** Springs the stretch and swing toward the current speed (all back to rest once it stops). */
  function jiggle(dt: number) {
    spring(stretchX, Math.abs(Math.tanh(velocity.x / SWEEP_X)), 320, 15, dt);
    spring(stretchY, Math.abs(Math.tanh(velocity.y / SWEEP_Y)), 320, 15, dt);
    spring(tilt, 3 * Math.tanh(velocity.x / SWEEP_X), 200, 12, dt);
  }

  let lastMaterial = -1;
  function draw() {
    const ew = clamp(width_.at);
    const eh = height_.at;
    const e = clamp(eh);
    // Swelling, it thins a little across, as liquid keeps its volume.
    const w = lerp(width, compactWidth, ew) - swallow.at * 0.6;
    const h = lerp(height, compactHeight, eh) + swallow.at;
    root.style.width = `${w}px`;
    root.style.height = `${h}px`;
    // Swept fast, it stretches along the move and thins across it (a squash when the overshoot runs
    // negative); its trailing corners draw in like a drop's tail.
    const sx = Math.max(-0.6, Math.min(1, stretchX.at));
    const sy = Math.max(-0.6, Math.min(1, stretchY.at));
    const ax = Math.tanh(velocity.x / SWEEP_X);
    const ay = Math.tanh(velocity.y / SWEEP_Y);
    const scaleX = popX * (1 + 0.1 * sx - 0.06 * sy);
    const scaleY = pop * (1 + 0.16 * sy - 0.07 * sx);
    root.style.transform = `translate(${x}px, ${y}px) rotate(${tilt.at.toFixed(2)}deg) scale(${scaleX}, ${scaleY})`;
    // Corners bulge while the frame is still pouring in, elliptical and uneven, then settle round.
    const base = lerp(rowRadius, 18, e);
    const pour = Math.min(h / 2, Math.max(0, bulge.at));
    const left = ax > 0 ? 1 - 0.5 * ax : 1;
    const right = ax < 0 ? 1 + 0.5 * ax : 1;
    const top = ay > 0 ? 1 - 0.5 * ay : 1;
    const bottom = ay < 0 ? 1 + 0.5 * ay : 1;
    const rx = (side: number, bulge: number) =>
      `${Math.max(0, (base + bulge) * side).toFixed(1)}px`;
    root.style.borderRadius = `${rx(left * top, pour * 0.4)} ${rx(right * top, pour)} ${rx(right * bottom, pour)} ${rx(left * bottom, pour * 0.4)} / ${rx(top * left, pour * 0.6)} ${rx(top * right, pour * 0.8)} ${rx(bottom * right, pour * 0.8)} ${rx(bottom * left, pour * 0.6)}`;
    if (stack) {
      stack.style.width = `${w}px`;
      stack.style.height = `${h}px`;
      stack.style.transform = `translate(${x}px, ${y + 9}px) rotate(${tilt.at.toFixed(2)}deg) scale(${scaleX * 0.95}, ${scaleY * 0.95})`;
      stack.style.borderRadius = root.style.borderRadius;
    }
    // Keep glass and shadow stable while the card moves at its lifted size.
    const material = Math.round(e * 100);
    if (material !== lastMaterial) {
      lastMaterial = material;
      const frost = `blur(${18 * e}px) saturate(${1 + 0.4 * e})`;
      root.style.backgroundColor = `color-mix(in srgb, rgb(var(--drag-card-rgb) / 0.5) ${material}%, ${background})`;
      root.style.backdropFilter = frost;
      root.style.setProperty("-webkit-backdrop-filter", frost);
      root.style.boxShadow = `0 ${4 * e}px ${12 * e}px rgb(0 0 0 / ${0.35 * e}), 0 ${20 * e}px ${48 * e}px rgb(0 0 0 / ${0.55 * e}), inset 0 0 0 1px rgb(255 255 255 / ${0.1 * e})`;
      if (stack) {
        stack.style.opacity = String(e);
        stack.style.backgroundColor = `color-mix(in srgb, ${root.style.backgroundColor} 88%, black)`;
        stack.style.backdropFilter = frost;
        stack.style.setProperty("-webkit-backdrop-filter", frost);
      }
    }
    const ep = pieces_.at;
    const scale = lerp(1, GROW, ep);
    for (const piece of pieces) {
      if (piece.kind === "other") {
        // Everything but the cover and name fades early in the draw-in (and late in the widening).
        piece.el.style.opacity = String(clamp(1 - progress / EARLY));
        continue;
      }
      const pieceLeft = piece.kind === "cover" ? inset : titleLeft;
      const top = (compactHeight - piece.height * GROW) / 2;
      // The title trails the cover a little, as if carried along in the flow.
      const t = piece.kind === "title" ? lerp(ep, clamp(ew), 0.35) : ep;
      piece.el.style.transform = `translate(${(pieceLeft - piece.left) * t}px, ${(top - piece.top) * ep + ((h - compactHeight) / 2) * e}px) scale(${scale})`;
      if (piece.kind === "title")
        piece.el.style.width = `${lerp(piece.width, titleWidth, clamp(ep))}px`;
    }
    for (const mark of marks) {
      mark.el.style.opacity = String(clamp(1 - progress / EARLY));
      mark.el.style.width = `${mark.width * (1 - progress)}px`;
      mark.el.style.marginLeft = `${lerp(mark.left, -mark.gap, progress)}px`;
      mark.el.style.marginRight = `${mark.right * (1 - progress)}px`;
    }
  }

  function tick(now: number) {
    frame = 0;
    const dt = Math.max(0, Math.min(0.05, (now - last) / 1000));
    last = now;
    if (landing) {
      const t = clamp((now - landing.start) / LAND_MS);
      const k = ease(t);
      // Set down on a fixed curve, so it lands exactly over its slot when the row returns.
      width_.at = landing.width * (1 - k);
      height_.at = landing.height * (1 - k);
      pieces_.at = landing.pieces * (1 - k);
      width_.speed = height_.speed = 0;
      progress = Math.min(progress, clamp(width_.at));
      velocity.x = velocity.y = 0;
      jiggle(dt);
      // End any residual stretch exactly at the live row's geometry.
      const settle = 1 - t;
      for (const value of [stretchX, stretchY, tilt, swallow, bulge]) {
        value.at *= settle;
        value.speed *= settle;
      }
      spring(bulge, 0, 260, 26, dt);
      spring(swallow, 0, 260, 21, dt);
      const to = landing.to;
      const dip = expressiveMotion() ? LAND_DIP : 0;
      const across = Math.min(1, PHONE_ROW_WIDTH / Math.max(1, to?.width ?? PHONE_ROW_WIDTH));
      pop = lerp(landing.pop, 1 - dip, k);
      popX = lerp(landing.pop, 1 - dip * across, k);
      if (to) {
        x = lerp(landing.from.x, to.left, k);
        y = lerp(landing.from.y, to.top, k);
      } else root.style.opacity = String(1 - k);
      draw();
      if (t >= 1) {
        const { done } = landing;
        remove();
        done();
        return;
      }
    } else {
      const t = clamp((now - lifted) / LIFT_MS);
      spring(width_, 1, 300, 26, dt);
      spring(height_, 1, 170, 20, dt);
      spring(pieces_, 1, 220, 24, dt);
      progress = Math.max(progress, clamp(width_.at));
      spring(
        bulge,
        Math.abs(width_.speed) * 5 + Math.abs(height_.speed) * 3,
        260,
        26,
        dt,
      );
      pop = popX = 1 + 0.05 * Math.sin(Math.PI * t);
      spring(swallow, 0, 260, 21, dt);
      if (dt > 0) {
        const smooth = 1 - Math.exp(-dt / 0.045);
        velocity.x = lerp(velocity.x, (pointer.x - lastPointer.x) / dt, smooth);
        velocity.y = lerp(velocity.y, (pointer.y - lastPointer.y) / dt, smooth);
      }
      lastPointer = pointer;
      jiggle(dt);
      // Animate the grab point as the row folds, never the pointer coordinates.
      x = pointer.x - lerp(grabX, compactGrabX, clamp(width_.at));
      y = pointer.y - lerp(grabY, compactGrabY, clamp(height_.at));
      draw();
      const atRest = (
        value: { at: number; speed: number },
        target: number,
        tolerance: number,
      ) =>
        Math.abs(value.at - target) < tolerance &&
        Math.abs(value.speed) < tolerance * 10;
      if (
        t >= 1 &&
        atRest(width_, 1, 0.001) &&
        atRest(height_, 1, 0.001) &&
        atRest(pieces_, 1, 0.001) &&
        atRest(stretchX, 0, 0.001) &&
        atRest(stretchY, 0, 0.001) &&
        atRest(tilt, 0, 0.01) &&
        atRest(bulge, 0, 0.1) &&
        atRest(swallow, 0, 0.05) &&
        Math.abs(velocity.x) + Math.abs(velocity.y) < 1
      )
        return;
    }
    frame = requestAnimationFrame(tick);
  }

  function remove() {
    cancelAnimationFrame(frame);
    frame = 0;
    root.remove();
    stack?.remove();
  }

  function resume() {
    if (frame) return;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }

  draw();
  frame = requestAnimationFrame(tick);
  return {
    follow(nextX, nextY) {
      pointer = { x: nextX, y: nextY };
      resume();
    },
    land(target, done) {
      landing = {
        from: { x, y },
        to: target,
        width: clamp(width_.at),
        height: height_.at,
        pieces: pieces_.at,
        pop,
        start: performance.now(),
        done,
      };
      resume();
    },
    gulp(size) {
      if (landing) return;
      // Kicked inward: a nearly damped spring pulls it in, then pops it back out to size.
      swallow.speed -= size * 28;
      resume();
    },
    finish() {
      remove();
      landing?.done();
      landing = null;
    },
    remove,
  };
}
