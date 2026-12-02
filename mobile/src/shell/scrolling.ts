/**
 * When a list last moved. A finger landing on a moving list is catching it, as on iOS: that touch
 * stops the scroll and nothing else, so rows under it don't light up or lift.
 */
let lastMoved = 0;
export const noteScroll = () => { lastMoved = Date.now(); };
export const listMoving = () => Date.now() - lastMoved < 100;
