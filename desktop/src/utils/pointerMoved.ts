let latest: { event: PointerEvent; x: number; y: number; moved: boolean } | undefined;

/**
 * Whether the pointer itself moved, rather than the page shifting under a still one. Compares places on the screen:
 * WebView2 can report no `movementX` or `movementY` for a real move, once the pointer has left the page and come back.
 */
export function pointerMoved(event: PointerEvent) {
  // Several listeners ask about the same event.
  if (latest?.event !== event) {
    const { screenX: x, screenY: y } = event;
    const moved = Boolean(event.movementX || event.movementY) || (latest !== undefined && (x !== latest.x || y !== latest.y));
    latest = { event, x, y, moved };
  }
  return latest.moved;
}
