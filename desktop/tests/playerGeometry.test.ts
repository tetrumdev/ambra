import { describe, expect, test } from "bun:test";
import { MINI_HEIGHT, PLAYER_HANDLE_HEIGHT, TAB_BAR_HEIGHT, playerBackdrop, playerFrame, playerLayout } from "../../mobile/src/playerGeometry";

test("closing from lyrics carries one title down beside the artwork", () => {
  const layout = playerLayout(393, 852, 59, 34);
  for (let p = 0; p <= 1; p += 0.01) {
    const f = playerFrame(layout, p, 1, 1);
    expect(f.textOpacity[1]).toBe(0);
    expect(f.textOpacity[0] + f.textOpacity[2]).toBeCloseTo(1);
    // Wherever the small player's line shows, the header's is in the same place.
    if (f.textOpacity[0] > 0) {
      expect(Math.abs(f.textLeft[2] - f.textLeft[0])).toBeLessThan(2.1);
      expect(Math.abs(f.textTop[2] - f.textTop[0])).toBeLessThan(3.1);
    }
  }
});

const phones = [
  { width: 320, height: 568, top: 20, bottom: 0 },
  { width: 375, height: 667, top: 20, bottom: 0 },
  { width: 390, height: 844, top: 59, bottom: 34 },
  { width: 430, height: 932, top: 59, bottom: 34 },
  { width: 768, height: 1024, top: 24, bottom: 20 },
];

describe("continuous player geometry", () => {
  test("the grab handle follows the card edge and clears the status bar and artwork", () => {
    for (const phone of phones) {
      const layout = playerLayout(phone.width, phone.height, phone.top, phone.bottom);
      for (let step = 25; step <= 100; step++) {
        const frame = playerFrame(layout, step / 100, 1, 1);
        expect(frame.top + frame.handleInset).toBeCloseTo(Math.max(frame.top, phone.top));
        expect(frame.handleInset + PLAYER_HANDLE_HEIGHT / 2 + 3).toBeLessThan(frame.artTop);
      }
    }
  });

  test("the album background follows both card edges and fades continuously", () => {
    for (const phone of phones) {
      const layout = playerLayout(phone.width, phone.height, phone.top, phone.bottom);
      let previous = 0;
      for (let step = 0; step <= 100; step++) {
        const frame = playerFrame(layout, step / 100);
        const layer = playerBackdrop(layout, frame);
        const centre = phone.height / 2 + layer.translateY;
        expect(centre - phone.height * layer.scaleY / 2).toBeCloseTo(frame.top);
        expect(centre + phone.height * layer.scaleY / 2).toBeCloseTo(frame.top + frame.height);
        expect(layer.scaleX * phone.width).toBeCloseTo(frame.width);
        expect(layer.opacity).toBeGreaterThanOrEqual(previous);
        expect(layer.opacity - previous).toBeLessThan(0.025);
        if (step === 0) expect(layer.opacity).toBe(0);
        previous = layer.opacity;
      }
      expect(previous).toBe(1);
    }
  });
  test("lyrics mode uses the same artwork in a compact header and keeps transport below the lyric viewport", () => {
    for (const phone of phones) {
      const layout = playerLayout(phone.width, phone.height, phone.top, phone.bottom);
      for (const scale of [1, 0.9]) {
        const compact = playerFrame(layout, 0, scale, 1);
        const header = playerFrame(layout, 1, scale, 1);
        expect(compact.artSize).toBe(44);
        expect(compact.textLeft[0]).toBe(66);
        expect(compact.textOpacity[0]).toBe(1);
        expect(header.artSize).toBeCloseTo(56);
        expect(header.artLeft).toBeCloseTo(30);
        expect(header.textLeft[2]).toBe(100);
        expect(header.textTop[2] + 41).toBeLessThan(layout.lyricsTop);
        expect(layout.lyricsTop + layout.lyricsHeight).toBeLessThan(layout.lyricsProgressTop);
        expect(layout.lyricsProgressTop + 36).toBeLessThan(layout.lyricsControlsTop);
        expect(layout.lyricsControlsTop + 50).toBeLessThan(phone.height - phone.bottom - 52);
      }
    }
  });
  test("collapsed artwork stays 44 points and aligns with the mini-player, including when paused", () => {
    for (const phone of phones) {
      const layout = playerLayout(phone.width, phone.height, phone.top, phone.bottom);
      for (const scale of [1, 0.9]) {
        const f = playerFrame(layout, 0, scale);
        expect(f.height).toBe(MINI_HEIGHT);
        expect(f.left + f.artLeft).toBe(18);
        expect(f.artSize).toBe(44);
        expect(f.artTop).toBe((MINI_HEIGHT - f.artSize) / 2);
        const tabBarTop = phone.height - layout.navigationMargin - TAB_BAR_HEIGHT;
        expect(layout.navigationMargin).toBe(phone.top === 59 ? 27 : 10);
        expect(tabBarTop - (f.top + f.height)).toBe(14);
        expect(f.textLeft[0]).toBe(f.artLeft + f.artSize + 12);
        expect(f.width - f.textLeft[0] - 96).toBeGreaterThan(0);
      }
    }
  });

  test("expanded artwork centers while paused without shifting metadata, progress or controls", () => {
    for (const phone of phones) {
      const layout = playerLayout(phone.width, phone.height, phone.top, phone.bottom);
      const playing = playerFrame(layout, 1);
      const paused = playerFrame(layout, 1, 0.9);
      expect(playing.left).toBe(0);
      expect(playing.top).toBe(0);
      expect(playing.width).toBe(phone.width);
      expect(playing.height).toBe(phone.height);
      expect(playing.artLeft + playing.artSize / 2).toBeCloseTo(phone.width / 2);
      expect(paused.artLeft + paused.artSize / 2).toBeCloseTo(phone.width / 2);
      expect(paused.artTop + paused.artSize / 2).toBeCloseTo(playing.artTop + playing.artSize / 2);
      expect(paused.textTop[1]).toBeCloseTo(playing.textTop[1]);
      expect(playing.textTop[1]).toBeCloseTo(playing.artTop + playing.artSize + 24);
      expect(playing.textLeft[1]).toBeCloseTo(30);
      expect(playing.width - 2 * playing.textLeft[1]).toBeCloseTo(phone.width - 60);
      expect(layout.controlsTop).toBeGreaterThan(layout.progressTop + 36);
      expect(layout.controlsTop + 50).toBeLessThan(phone.height - phone.bottom - 52);
    }
  });

  test("artwork stays inside its surface and the two labels crossfade without a blank frame", () => {
    for (const phone of phones) {
      const layout = playerLayout(phone.width, phone.height, phone.top, phone.bottom);
      for (const scale of [1, 0.9]) {
        for (let step = 0; step <= 100; step++) {
          const f = playerFrame(layout, step / 100, scale);
          expect(f.left).toBeGreaterThanOrEqual(0);
          expect(f.left + f.width).toBeLessThanOrEqual(phone.width + 0.001);
          expect(f.top + f.height).toBeLessThanOrEqual(phone.height + 0.001);
          expect(f.artLeft).toBeGreaterThanOrEqual(0);
          expect(f.artTop).toBeGreaterThanOrEqual(0);
          expect(f.artLeft + f.artSize).toBeLessThanOrEqual(f.width + 0.001);
          expect(f.artTop + f.artSize).toBeLessThanOrEqual(f.height + 0.001);
          for (const opacity of f.textOpacity) {
            expect(opacity).toBeGreaterThanOrEqual(0);
            expect(opacity).toBeLessThanOrEqual(1);
          }
          expect(Math.max(...f.textOpacity)).toBeGreaterThanOrEqual(0.8);
          if (f.textOpacity[0] > 0) {
            expect(f.textLeft[0]).toBeCloseTo(f.artLeft + f.artSize + 12);
            expect(f.textTop[0] + 50).toBeLessThanOrEqual(f.height + 0.001);
          }
          if (f.textOpacity[1] > 0) {
            expect(f.textTop[1]).toBeGreaterThanOrEqual(f.artTop + f.artSize);
            expect(f.textTop[1] + 50).toBeLessThanOrEqual(f.height + 0.001);
          }
        }
      }
    }
  });
});
