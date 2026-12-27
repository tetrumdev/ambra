import { expect, test } from "bun:test";
import { entranceOver, holdWork, markOpened, nextTurn, type Turn } from "../src/shell/arrivalOrder";

const section = (top: number, height = 200): Turn => ({ frame: () => ({ top, height }), ready: () => true, spend: 0, play: () => {} });

test("sections come in from the top down, however they mounted", () => {
  const [low, high, middle] = [section(500), section(0), section(250)];
  const queue = new Set([low, high, middle]);
  const order: Turn[] = [];
  for (let next = nextTurn(queue, 700).turn; next; next = nextTurn(queue, 700).turn) { order.push(next); queue.delete(next); }
  expect(order).toEqual([high, middle, low]);
});

test("a section below the screen, hidden, or gone takes no turn", () => {
  const [seen, below, hidden] = [section(100), section(700), section(0, 0)];
  const gone: Turn = { ...section(0), frame: () => null };
  expect(nextTurn([below, hidden, gone, seen], 700)).toEqual({ turn: seen, unseen: [below, hidden, gone] });
  expect(nextTurn([below], 700).turn).toBeNull();
});

test("work that loads while the app comes in waits for it, then goes one piece at a time", async () => {
  let done = 0;
  await entranceOver();
  holdWork();
  const pieces = [entranceOver(), entranceOver()].map(piece => piece.then(() => { done++; }));
  await Bun.sleep(20);
  expect(done).toBe(0);
  markOpened();
  await pieces[0];
  expect(done).toBe(1);
  await pieces[1];
  expect(done).toBe(2);
});
