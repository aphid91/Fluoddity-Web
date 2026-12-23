/**
 * The two static lights, as what comes in at the edge of the world.
 *
 * A PURE LEAF, like `lightMath.ts`. The solver has always had a rim just outside
 * the last pixels, which was opaque and dark. The static lights make it glow:
 *
 *   the Bar   glows along part of the rim, the same in every direction
 *   the Sun   glows along all of it, but only in one direction
 *
 * So one is a profile over places and the other over directions, and this works
 * out both. `shaders/lightSolve.wgsl` says how the solve carries them.
 */

import type { LightGrid } from './lightMath.ts';
import { coneTable } from './lightMath.ts';

export interface EdgeLights {
  /** The middle of the Bar in turns, 1/8 being the corner; and the share of the rim it covers. */
  readonly barTurn: number;
  readonly barSpan: number;
  /** Where the Sun is, in turns anticlockwise from the right. */
  readonly sunTurn: number;
  /** Radians from the middle of its disc to its edge. */
  readonly sunSpread: number;
}

/** How much of the Bar fades at each end, of the distance from there to its middle. */
const BAR_FADE = 0.25;
/** The Sun is at least this many of the longest rays' steps wide, or it would flicker as it turned. */
const MIN_SUN_STEPS = 2;

/**
 * What the shader's `outside` holds for one axis of the solve: the Sun's angular
 * weights going forward and back, laid out as `coneTable`'s, then the Bar along
 * the first row, the last row, the near end and the far end. The ends have a
 * zero more, for the row past the last.
 */
export function outsideTable(
  lights: EdgeLights,
  grid: LightGrid,
  worldSize: readonly [number, number],
  axis: 0 | 1,
): Float32Array<ArrayBuffer> {
  const [w, h] = worldSize;
  const [cols, rows] = axis === 0 ? [grid.width, grid.height] : [grid.height, grid.width];
  const [along, across] = axis === 0 ? [w, h] : [h, w];
  const ratio = across / rows / (along / cols);

  // Light FROM the Sun travels the other way.
  const travel = 2 * Math.PI * lights.sunTurn + Math.PI;
  const spread = Math.max(lights.sunSpread, MIN_SUN_STEPS / Math.min(grid.width, grid.height));
  // As much light in all as from being surrounded, however it is spread.
  const sun = (angle: number): number => {
    const off = Math.abs(wrapAngle(angle - travel)) / spread;
    return off < 1 ? ((1 + Math.cos(Math.PI * off)) * Math.PI) / spread : 0;
  };
  const heading = (angle: number): number => (axis === 0 ? angle : Math.PI / 2 - angle);
  const forward = coneTable(cols, ratio, (a) => sun(heading(a)));
  const back = coneTable(cols, ratio, (a) => sun(heading(a) + Math.PI));

  const bar = barProfile(lights, w, h, 1 / (2 * Math.max(grid.width, grid.height)));
  const cells = (count: number, at: (t: number) => number): number[] =>
    Array.from({ length: count }, (_, i) => at((i + 0.5) / count - 0.5));
  const place = (x: number, y: number): number =>
    axis === 0 ? bar(x * w, y * h) : bar(y * w, x * h);

  const table = new Float32Array(2 * forward.length + 2 * cols + 2 * (rows + 1));
  table.set(forward);
  table.set(back, forward.length);
  let start = 2 * forward.length;
  table.set(cells(cols, (t) => place(t, -0.5)), start);
  table.set(cells(cols, (t) => place(t, 0.5)), (start += cols));
  table.set(cells(rows, (t) => place(-0.5, t)), (start += cols));
  table.set(cells(rows, (t) => place(0.5, t)), start + rows + 1);
  return table;
}

/** How brightly the Bar glows at a point of the world's edge, 0..1. */
function barProfile(
  { barTurn, barSpan }: EdgeLights,
  w: number,
  h: number,
  pixel: number,
): (x: number, y: number) => number {
  if (barSpan >= 1) return () => 1;
  const around = 2 * (w + h);
  /** The way round the edge, anticlockwise from the middle of the right side. */
  const walk = (x: number, y: number): number => {
    const [right, top] = [x / w - 0.5, y / h - 0.5].map((d) => Math.abs(d) < 1e-9);
    if (right) return y;
    if (top) return h / 2 + (w / 2 - x);
    if (Math.abs(x / w + 0.5) < 1e-9) return h / 2 + w + (h / 2 - y);
    return 1.5 * h + w + (x + w / 2);
  };
  const [c, s] = [Math.cos(2 * Math.PI * barTurn), Math.sin(2 * Math.PI * barTurn)];
  const m = 2 * Math.max(Math.abs(c), Math.abs(s));
  // Exactly on an edge, which `walk` looks for.
  const middle = walk((c / m) * w, (s / m) * h);
  // Never narrower than a few pixels, so that it slides rather than hops.
  const half = Math.max((barSpan * around) / 2, 2 * pixel * around);
  const fade = Math.max(BAR_FADE * half, pixel * around);
  return (x, y) => {
    const d = Math.abs(walk(x, y) - middle) % around;
    return Math.min(1, Math.max(0, (half - Math.min(d, around - d)) / fade));
  };
}

function wrapAngle(angle: number): number {
  return angle - 2 * Math.PI * Math.round(angle / (2 * Math.PI));
}
