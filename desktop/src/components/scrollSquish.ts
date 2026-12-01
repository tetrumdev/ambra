/** Shortest a thumb gets, pressed against an end. */
const SQUISHED = 8;

/**
 * Places `thumb` at `top`, `height` tall, pressed into the end its list is stretched past. Only a
 * list that really overscrolls (WebKit's rubber-band) squishes it, so the thumb springs with the list.
 */
export function drawThumb(thumb: HTMLElement, top: number, height: number, overscroll = 0) {
  const scale = overscroll ? Math.max(SQUISHED, height - Math.abs(overscroll)) / height : 1;
  thumb.style.transformOrigin = overscroll < 0 ? "50% 0" : "50% 100%";
  thumb.style.transform = scale === 1 ? `translate3d(0, ${top}px, 0)` : `translate3d(0, ${top}px, 0) scaleY(${scale})`;
}

/** How far `element` is scrolled past either end right now (WebKit reports rubber-banding this way); down is positive. */
export function overscrollOf(element: HTMLElement, maximumScroll: number) {
  const top = element.scrollTop;
  return top < 0 ? top : top > maximumScroll ? top - maximumScroll : 0;
}
