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
/** Quick, as on mobile (ripple.ts), so a drop feels instant. */
export const LAND_MS = 200;
/** How far a dropped row sinks as it's set down, the ripple's depth at its centre. */
export const LAND_DIP = 0.02;
/** The row width the dip is sized for across: a wider row gives no more across than a phone's does. */
export const PHONE_ROW_WIDTH = 400;
/** Pieces the card ends up covering (left of its right edge) fade over this first part of the shrink. */
const EARLY = 0.35;

type Piece = { el: HTMLElement; left: number; top: number; width: number; height: number; kind: "cover" | "title" | "other" };

const clamp = (value: number) => Math.min(1, Math.max(0, value));
const lerp = (from: number, to: number, t: number) => from + (to - from) * t;
/** The set-down curve, mobile's `Easing.out(Easing.cubic)`: it moves at once and eases into its slot. */
const ease = (t: number) => 1 - (1 - t) ** 3;

/** Copies every computed style onto the clone, so it looks the same away from the list's rules. */
function freeze(source: Element, clone: HTMLElement) {
  const computed = getComputedStyle(source);
  let text = "";
  for (let index = 0; index < computed.length; index++) {
    const name = computed[index];
    text += `${name}:${computed.getPropertyValue(name)};`;
  }
  clone.style.cssText = `${text}transition:none;animation:none;`;
  clone.removeAttribute("id");
  clone.removeAttribute("data-track-id");
  clone.removeAttribute("data-virtual-item");
  clone.removeAttribute("data-tooltip");
}

function freezeDeep(source: Element, clone: HTMLElement) {
  freeze(source, clone);
  const sources = source.querySelectorAll("*");
  const clones = clone.querySelectorAll<HTMLElement>("*");
  sources.forEach((element, index) => { if (clones[index]) freeze(element, clones[index]); });
}

/** How wide a piece runs with all its content (title, badge, provider mark) and no truncation. */
function naturalWidth(el: HTMLElement) {
  const width = el.style.width;
  el.style.width = "max-content";
  const natural = el.getBoundingClientRect().width;
  el.style.width = width;
  return natural;
}

export function liftRow(row: HTMLElement, pointerX: number, pointerY: number): Ghost {
  const rect = row.getBoundingClientRect();
  const width = rect.width;
  const height = rect.height;
  const background = getComputedStyle(row).backgroundColor;
  const root = row.cloneNode(false) as HTMLElement;
  freeze(row, root);
  Object.assign(root.style, {
    position: "fixed", left: "0", top: "0", margin: "0", padding: "0", border: "0", display: "block",
    overflow: "hidden", pointerEvents: "none", zIndex: "1000", boxSizing: "border-box", opacity: "1", visibility: "visible",
    transformOrigin: "50% 50%",
  });
  root.setAttribute("aria-hidden", "true");
  root.inert = true;

  const coverSource = row.querySelector<HTMLElement>(".coverImgContainer");
  const titleSource = row.querySelector<HTMLElement>(".trackName, .sidebarPlaylistName");
  const sources: HTMLElement[] = [];
  for (const child of Array.from(row.children) as HTMLElement[]) {
    // The cover shares a cell with the play button; each goes its own way.
    if (coverSource && child !== coverSource && child.contains(coverSource)) sources.push(...Array.from(child.children) as HTMLElement[]);
    else sources.push(child);
  }
  const pieces: Piece[] = sources.filter(source => source.getClientRects().length).map(source => {
    const box = source.getBoundingClientRect();
    const el = source.cloneNode(true) as HTMLElement;
    freezeDeep(source, el);
    Object.assign(el.style, {
      position: "absolute", margin: "0", boxSizing: "border-box", transformOrigin: "0 0",
      left: `${box.left - rect.left}px`, top: `${box.top - rect.top}px`, width: `${box.width}px`, height: `${box.height}px`,
    });
    // The title's text sizes to itself in the card, not to the column widths it was copied at.
    if (source === titleSource) for (const inner of el.querySelectorAll<HTMLElement>("*")) {
      if (inner instanceof SVGElement || inner instanceof HTMLImageElement) continue;
      inner.style.removeProperty("width");
      inner.style.removeProperty("inline-size");
    }
    root.appendChild(el);
    return { el, left: box.left - rect.left, top: box.top - rect.top, width: box.width, height: box.height, kind: source === coverSource ? "cover" : source === titleSource ? "title" : "other" };
  });

  // The card: cover and title side by side, grown, with room around them.
  const cover = pieces.find(piece => piece.kind === "cover");
  const title = pieces.find(piece => piece.kind === "title");
  const compactHeight = height * TALLER;
  // The cover sits as far in from the side as from the top and bottom.
  const inset = cover ? (compactHeight - cover.height * GROW) / 2 : PAD;
  const titleLeft = cover ? inset + cover.width * GROW + GAP : inset;
  document.body.appendChild(root);
  // The card shows just the cover and the name: the service mark fades and closes up after the
  // name, so the card ends with its usual padding and nothing pops out of it.
  const marks = title ? Array.from(title.el.querySelectorAll<HTMLElement>(".providerIcon")).map(el => {
    const { width: markWidth } = el.getBoundingClientRect();
    const gap = parseFloat(getComputedStyle(title.el).columnGap) || 0;
    Object.assign(el.style, { flexShrink: "0", overflow: "hidden" });
    return { el, width: markWidth, gap };
  }) : [];
  for (const mark of marks) mark.el.style.display = "none";
  const titleWidth = title ? Math.min(naturalWidth(title.el), TITLE_MAX) : 0;
  for (const mark of marks) mark.el.style.display = "";
  const compactWidth = Math.min(width, titleLeft + titleWidth * GROW + Math.max(inset, PAD) + 4);
  const grabX = pointerX - rect.left;
  const grabY = pointerY - rect.top;
  // However it was grabbed, the card settles centred on the pointer.
  const compactGrabX = compactWidth / 2;
  const compactGrabY = compactHeight / 2;
  let lastX = pointerX;

  /**
   * The draw-in runs on springs, a touch under-damped, rather than a fixed curve: the width leads,
   * the height catches up a beat later and overshoots, and the pieces trail the frame, so the row
   * pours itself into the card like liquid rather than resizing.
   */
  const width_ = { at: 0, speed: 0 };
  const height_ = { at: 0, speed: 0 };
  const pieces_ = { at: 0, speed: 0 };
  /** How hard it's being swept sideways (−1 to 1), followed with a jelly lag. */
  const lean = { at: 0, speed: 0 };
  /** How far the corners bulge, followed smoothly so they never snap as the motion changes. */
  const bulge = { at: 0, speed: 0 };
  /** How far along the draw-in is, only ever moving one way, so the pieces it hides only fade. */
  let progress = 0;
  let x = rect.left;
  let y = rect.top;
  let pointer = { x: pointerX, y: pointerY };
  /** A brief swell as it's picked up and a give as it lands, so both moments land. */
  let pop = 1;
  /** Across, the landing sink only gives as much as on a phone-wide row, as the ripple it hands over to does. */
  let popX = 1;
  let landing: { from: { x: number; y: number }; to: DOMRect | null; width: number; height: number; pieces: number; start: number; done: () => void } | null = null;
  const lifted = performance.now();
  let last = lifted;
  let frame = 0;

  function spring(value: { at: number; speed: number }, target: number, stiffness: number, damping: number, dt: number) {
    value.speed += (stiffness * (target - value.at) - damping * value.speed) * dt;
    value.at += value.speed * dt;
  }

  function draw() {
    const ew = width_.at;
    const eh = height_.at;
    const e = clamp(eh);
    const w = lerp(width, compactWidth, ew);
    const h = lerp(height, compactHeight, eh);
    root.style.width = `${w}px`;
    root.style.height = `${h}px`;
    // Swept fast, it stretches along the move and thins; its trailing corners draw in like a drop's tail.
    const a = Math.max(-1, Math.min(1, lean.at));
    const stretch = Math.abs(a);
    root.style.transform = `translate(${x}px, ${y}px) scale(${popX * (1 + 0.1 * stretch)}, ${pop * (1 - 0.07 * stretch)})`;
    // Corners bulge while the frame is still pouring in, elliptical and uneven, then settle round.
    const base = 18 * e;
    const pour = Math.min(h / 2, Math.max(0, bulge.at));
    const tail = 1 - 0.5 * stretch;
    const left = a > 0 ? tail : 1;
    const right = a < 0 ? tail : 1;
    const rx = (side: number, bulge: number) => `${Math.max(0, (base + bulge) * side).toFixed(1)}px`;
    root.style.borderRadius = `${rx(left, pour * 0.4)} ${rx(right, pour)} ${rx(right, pour)} ${rx(left, pour * 0.4)} / ${rx(1, pour * 0.6)} ${rx(1, pour * 0.8)} ${rx(1, pour * 0.8)} ${rx(1, pour * 0.6)}`;
    // Frosted glass over the list rather than a solid block.
    root.style.backgroundColor = `color-mix(in srgb, rgb(34 34 34 / 0.5) ${Math.round(e * 100)}%, ${background})`;
    const frost = `blur(${18 * e}px) saturate(${1 + 0.4 * e})`;
    root.style.backdropFilter = frost;
    root.style.setProperty("-webkit-backdrop-filter", frost);
    // A close shadow under its edge and a wide, soft one below, so it reads as held up off the list.
    root.style.boxShadow = `0 ${4 * e}px ${12 * e}px rgb(0 0 0 / ${0.35 * e}), 0 ${20 * e}px ${48 * e}px rgb(0 0 0 / ${0.55 * e}), inset 0 0 0 1px rgb(255 255 255 / ${0.1 * e})`;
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
      piece.el.style.transform = `translate(${(pieceLeft - piece.left) * t}px, ${(top - piece.top) * ep + (h - compactHeight) / 2 * e}px) scale(${scale})`;
      if (piece.kind === "title") piece.el.style.width = `${lerp(piece.width, titleWidth, clamp(ep))}px`;
    }
    for (const mark of marks) {
      mark.el.style.opacity = String(clamp(1 - progress / EARLY));
      mark.el.style.width = `${mark.width * (1 - progress)}px`;
      mark.el.style.marginLeft = `${-mark.gap * progress}px`;
    }
  }

  function tick(now: number) {
    const dt = Math.min(0.034, (now - last) / 1000);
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
      spring(lean, 0, 300, 24, dt);
      spring(bulge, 0, 260, 26, dt);
      // It sinks as it's set down, coming to rest at the bottom of the dip; its row rebounds from there.
      pop = 1 - LAND_DIP * k;
      const to = landing.to;
      popX = 1 - LAND_DIP * k * Math.min(1, PHONE_ROW_WIDTH / Math.max(1, to?.width ?? PHONE_ROW_WIDTH));
      if (to) {
        x = lerp(landing.from.x, to.left, k);
        y = lerp(landing.from.y, to.top, k);
      } else root.style.opacity = String(1 - k);
      draw();
      if (t >= 1) { const { done } = landing; remove(); done(); return; }
    } else {
      const t = clamp((now - lifted) / LIFT_MS);
      spring(width_, 1, 300, 26, dt);
      spring(height_, 1, 170, 20, dt);
      spring(pieces_, 1, 220, 24, dt);
      progress = Math.max(progress, clamp(width_.at));
      spring(bulge, Math.abs(width_.speed) * 5 + Math.abs(height_.speed) * 3, 260, 26, dt);
      pop = popX = 1 + 0.05 * Math.sin(Math.PI * t);
      const sweep = dt > 0 ? (pointer.x - lastX) / dt : 0;
      spring(lean, Math.max(-1, Math.min(1, sweep / 2400)), 300, 24, dt);
      lastX = pointer.x;
      const grab = clamp(width_.at);
      x = pointer.x - lerp(grabX, compactGrabX, grab);
      y = pointer.y - lerp(grabY, compactGrabY, clamp(height_.at));
      draw();
    }
    frame = requestAnimationFrame(tick);
  }

  function remove() {
    cancelAnimationFrame(frame);
    root.remove();
  }

  draw();
  frame = requestAnimationFrame(tick);
  return {
    follow(nextX, nextY) { pointer = { x: nextX, y: nextY }; },
    land(target, done) {
      landing = { from: { x, y }, to: target, width: width_.at, height: height_.at, pieces: pieces_.at, start: performance.now(), done };
    },
    finish() {
      remove();
      landing?.done();
      landing = null;
    },
    remove,
  };
}
