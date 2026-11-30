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
const LAND_MS = 260;
/** Pieces the card ends up covering (left of its right edge) fade over this first part of the shrink. */
const EARLY = 0.35;

type Piece = { el: HTMLElement; left: number; top: number; width: number; height: number; kind: "cover" | "title" | "other" };

const clamp = (value: number) => Math.min(1, Math.max(0, value));
const lerp = (from: number, to: number, t: number) => from + (to - from) * t;
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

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
  const titleWidth = title ? Math.min(naturalWidth(title.el), TITLE_MAX) : 0;
  const compactWidth = Math.min(width, titleLeft + titleWidth * GROW + Math.max(inset, PAD) + 4);
  const grabX = pointerX - rect.left;
  const grabY = pointerY - rect.top;
  // However it was grabbed, the card settles centred on the pointer.
  const compactGrabX = compactWidth / 2;
  const compactGrabY = compactHeight / 2;
  /** Leans into fast sideways moves, like something with weight. */
  let tilt = 0;
  let lastX = pointerX;

  let shrink = 0;
  let x = rect.left;
  let y = rect.top;
  let pointer = { x: pointerX, y: pointerY };
  /** A brief swell as it's picked up and a give as it lands, so both moments land. */
  let pop = 1;
  let landing: { from: { x: number; y: number }; to: DOMRect | null; shrink: number; start: number; done: () => void } | null = null;
  const lifted = performance.now();
  let frame = 0;

  function draw() {
    const e = shrink;
    const w = lerp(width, compactWidth, e);
    root.style.width = `${w}px`;
    root.style.height = `${lerp(height, compactHeight, e)}px`;
    root.style.transform = `translate(${x}px, ${y}px) rotate(${tilt}deg) scale(${pop})`;
    root.style.borderRadius = `${18 * e}px`;
    // Frosted glass over the list rather than a solid block.
    root.style.backgroundColor = `color-mix(in srgb, rgb(34 34 34 / 0.5) ${Math.round(e * 100)}%, ${background})`;
    const frost = `blur(${18 * e}px) saturate(${1 + 0.4 * e})`;
    root.style.backdropFilter = frost;
    root.style.setProperty("-webkit-backdrop-filter", frost);
    root.style.boxShadow = `0 ${14 * e}px ${36 * e}px rgb(0 0 0 / ${0.45 * e}), inset 0 0 0 1px rgb(255 255 255 / ${0.1 * e})`;
    const scale = lerp(1, GROW, e);
    for (const piece of pieces) {
      if (piece.kind === "other") {
        // Past the card's edge, a piece goes as the edge passes over it; inside it, early in the shrink (and late in the widening).
        piece.el.style.opacity = String(piece.left < compactWidth
          ? clamp(1 - e / EARLY)
          : clamp((w - piece.left) / Math.max(1, piece.width)));
        continue;
      }
      const left = piece.kind === "cover" ? inset : titleLeft;
      const top = (compactHeight - piece.height * GROW) / 2;
      piece.el.style.transform = `translate(${(left - piece.left) * e}px, ${(top - piece.top) * e}px) scale(${scale})`;
      if (piece.kind === "title") piece.el.style.width = `${lerp(piece.width, titleWidth, e)}px`;
    }
  }

  function tick(now: number) {
    if (landing) {
      const t = clamp((now - landing.start) / LAND_MS);
      const k = ease(t);
      shrink = landing.shrink * (1 - k);
      tilt *= 0.8;
      pop = 1 - 0.025 * Math.sin(Math.PI * t);
      const to = landing.to;
      if (to) {
        x = lerp(landing.from.x, to.left, k);
        y = lerp(landing.from.y, to.top, k);
      } else root.style.opacity = String(1 - k);
      draw();
      if (t >= 1) { const { done } = landing; remove(); done(); return; }
    } else {
      const t = clamp((now - lifted) / LIFT_MS);
      shrink = ease(t);
      pop = 1 + 0.05 * Math.sin(Math.PI * t);
      tilt += (Math.max(-4, Math.min(4, (pointer.x - lastX) * 0.25)) - tilt) * 0.2;
      lastX = pointer.x;
      x = pointer.x - lerp(grabX, compactGrabX, shrink);
      y = pointer.y - lerp(grabY, compactGrabY, shrink);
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
      landing = { from: { x, y }, to: target, shrink, start: performance.now(), done };
    },
    finish() {
      remove();
      landing?.done();
      landing = null;
    },
    remove,
  };
}
