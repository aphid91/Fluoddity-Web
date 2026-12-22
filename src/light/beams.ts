/**
 * The two static lights, worked out as points: where each is, how far it has to
 * reach, and how strong it is.
 *
 * A PURE LEAF, like `lightMath.ts`. `staticLights.ts` runs what this decides, and
 * `shaders/lightStatic.wgsl` explains the method.
 *
 * ## One kind of light
 *
 * Both are a line that faces the middle of the world. The Bar is long and near,
 * so its shadows are soft; the Sun is short and far, so its shadows are hard. A
 * line is lit as a row of points, each with shadows of its own that average out.
 *
 * ## Outside or inside
 *
 * Distance 1 is the world's edge, whichever way that is. Nothing here treats
 * inside differently but the angle a point has to cover, which is all of it.
 */

import { rgbOf } from './lightColor.ts';
import type { LightGrid } from './lightMath.ts';

export interface StaticLight {
  /** At the middle of the world, 1 being as bright as being surrounded by lamps. */
  readonly brightness: number;
  /** 0xRRGGBB. */
  readonly color: number;
  /** From the middle of the world, 1 being its edge. */
  readonly distance: number;
  /** In turns, anticlockwise from the right. */
  readonly turn: number;
  /** In world units. */
  readonly length: number;
}

/** One point of a light, and the fan of rays that covers the world from it. */
export interface Beam {
  readonly origin: readonly [number, number];
  /** The middle of the fan, and half its spread, in radians. */
  readonly facing: number;
  readonly spread: number;
  /** Where along a ray the world begins and ends. */
  readonly near: number;
  readonly far: number;
  /** Its light at distance r is `power / hypot(r, blur)`. */
  readonly power: number;
  readonly blur: number;
  readonly rgb: readonly [number, number, number];
}

/** The most points one light is made of. */
export const MAX_BEAMS = 32;

/** The size of the map a beam's shadows are kept in. */
export function beamMapSize(grid: LightGrid): { readonly rays: number; readonly steps: number } {
  const side = Math.max(grid.width, grid.height);
  return { rays: 2 * side, steps: 1.5 * side };
}

/** Smallest radius a point's light is spread over, so it has a finite middle. */
const MIN_BLUR = 0.03;

/** The points of one light, for a world reaching `half` either way. */
export function beamsOf(
  light: StaticLight,
  half: readonly [number, number],
  grid: LightGrid,
): readonly Beam[] {
  if (!(light.brightness > 0)) return [];
  const angle = 2 * Math.PI * light.turn;
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const edge = Math.min(half[0] / Math.abs(c), half[1] / Math.abs(s));
  const away = light.distance * edge;

  // As many as it takes for neighbours' shadows to be about two pixels apart
  // where they have spread the most. A small or distant light needs few.
  const [hx, hy] = half;
  const gap = Math.hypot(Math.max(Math.abs(away * c) - hx, 0), Math.max(Math.abs(away * s) - hy, 0));
  const across = 2 * Math.hypot(hx, hy);
  const pixel = (2 * Math.max(hx, hy)) / Math.max(grid.width, grid.height);
  const penumbra = (light.length * across) / Math.max(gap, pixel);
  const count = Math.min(MAX_BEAMS, Math.max(1, Math.ceil(penumbra / (2 * pixel))));

  // Moving a light away changes its shadows and not the exposure: it is held at
  // the middle of the world. Moving one inside leaves it as strong as it was.
  const power = (light.brightness * Math.max(away, 1)) / count;
  const rgb = rgbOf(light.color);
  return Array.from({ length: count }, (_, i) => {
    const along = ((i + 0.5) / count - 0.5) * light.length;
    const origin = [away * c - along * s, away * s + along * c] as const;
    return {
      origin,
      ...fan(origin, half),
      power,
      // A row of points is a line only once each is as wide as the gaps.
      blur: Math.max(MIN_BLUR, light.length / count),
      rgb,
    };
  });
}

/** The narrowest fan of rays from `origin` that covers the world. */
function fan(
  [x, y]: readonly [number, number],
  [hx, hy]: readonly [number, number],
): Pick<Beam, 'facing' | 'spread' | 'near' | 'far'> {
  const corners = [[-hx, -hy], [hx, -hy], [-hx, hy], [hx, hy]] as const;
  const far = Math.max(...corners.map(([cx, cy]) => Math.hypot(cx - x, cy - y)));
  const near = Math.hypot(Math.max(Math.abs(x) - hx, 0), Math.max(Math.abs(y) - hy, 0));
  if (near === 0) return { facing: 0, spread: Math.PI, near, far };
  const facing = Math.atan2(-y, -x);
  const spread = Math.max(
    ...corners.map(([cx, cy]) => {
      const off = Math.atan2(cy - y, cx - x) - facing;
      return Math.abs(Math.atan2(Math.sin(off), Math.cos(off)));
    }),
  );
  // A little over, so that the world's edge is never sampled past the last ray.
  return { facing, spread: Math.min(Math.PI, spread * 1.01), near, far };
}
