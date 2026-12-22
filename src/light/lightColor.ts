/**
 * A colour as one number, 0xRRGGBB: how the Light settings store one, because a
 * preset and a link hold nothing but numbers. Also what the colour picker speaks.
 */

import { hsvToRgb } from '../sand/swatchColor.ts';

export const MAX_COLOR = 0xffffff;

/** Red, green and blue, each 0..1. */
export function rgbOf(color: number): readonly [number, number, number] {
  return [((color >> 16) & 255) / 255, ((color >> 8) & 255) / 255, (color & 255) / 255];
}

/** The colour of a hue in turns and a saturation, at full brightness. */
export function colorOfHue(hue: number, saturation: number): number {
  const [r, g, b] = hsvToRgb(hue, saturation, 1).map((v) => Math.round(v * 255));
  return (r! << 16) | (g! << 8) | b!;
}
