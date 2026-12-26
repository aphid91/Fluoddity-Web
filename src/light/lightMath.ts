/**
 * The arithmetic behind Light view: grid shape, ray counts and angular weights.
 *
 * A PURE LEAF -- no GPU, no state -- so the parts that are easy to get subtly
 * wrong can be tested under Node. What the solver does with these numbers is in
 * `lightSolver.ts`; how the whole method works is in docs/ARCHITECTURE.md,
 * "Light view".
 *
 * ## The grid
 *
 * The light is solved on a W x H grid laid over the WORLD, not the screen, so
 * panning and zooming never change it. Both sides are powers of two, because
 * rays are built by joining halves; the world's aspect is absorbed by letting
 * the pixels go non-square (at most sqrt(2):1 off, for any aspect the size
 * clamp does not cut short). That is what lets a ray leaving one edge of a Wrap
 * world re-enter at the other exactly.
 *
 * ## A "pass"
 *
 * Rays are solved twice: once for directions that move at least one column per
 * row crossed, once with the axes exchanged. Within a pass, `cols` is the axis
 * of travel, `rows` the axis across it, and a ray of length L is named by the
 * block of columns it spans, how many rows it RISES over them, and the row it
 * starts at.
 */

export interface LightGrid {
  readonly width: number;
  readonly height: number;
}

const MIN_SIDE = 32;
const MAX_SIDE = 2048;

/** The power-of-two grid nearest `resolution`^2 cells at the world's aspect. */
export function gridFor(resolution: number, aspect: number): LightGrid {
  const side = (length: number): number =>
    Math.min(MAX_SIDE, Math.max(MIN_SIDE, 2 ** Math.round(Math.log2(length))));
  const s = Math.sqrt(Number.isFinite(aspect) && aspect > 0 ? aspect : 1);
  return { width: side(resolution * s), height: side(resolution / s) };
}

/**
 * Where to put the grid for each of `count` solves that will be averaged, in pixels
 * of it either way.
 *
 * A lamp smaller than a pixel lights the four pixels around it, so its halo changes
 * shape as it crosses the grid. Averaged over solves with the grid in different
 * places, it does not. The places are Martin Roberts' R2 sequence, which covers the
 * pixel evenly for any count; and they average to zero, or the light would lie beside
 * its lamps. The same ones every frame, so that nothing flickers. It starts from the middle, because after a
 * reset the first solve is taken up whole and Afterglow remembers it.
 */
export function jitters(count: number): readonly (readonly [number, number])[] {
  const places = Array.from({ length: count }, (_, i) =>
    [0.7548776662466927, 0.5698402909980532].map((step) => (0.5 + step * i) % 1),
  );
  const middle = [0, 1].map((k) => places.reduce((sum, p) => sum + p[k]!, 0) / count);
  return places.map((p) => [p[0]! - middle[0]!, p[1]! - middle[1]!] as const);
}

/**
 * The resolution a Light Quality choice asks for, or null for Auto. In step
 * with `DROPDOWN_MODES.lightQuality` in ui/settingsSpec.ts; a test holds them so.
 */
export const LIGHT_RESOLUTIONS = [null, 128, 256, 512, 1024] as const;

export function resolutionFor(quality: number): number | null {
  return LIGHT_RESOLUTIONS[quality] ?? null;
}

/**
 * What Auto chooses, given the milliseconds a 256^2 solve took. Each doubling
 * costs about four times as much, so this allows the light at most half of a
 * 60 fps frame. An integrated GPU gets 128^2: soft, but the particles are drawn sharp
 * at any setting, and 256^2 would halve its frame rate.
 */
export function autoResolution(solveMs: number): number {
  return solveMs <= 2 ? 512 : solveMs <= 5 ? 256 : 128;
}

/**
 * What Auto chooses for Alternate Sweeps, given the same and the grid that is in use:
 * to halve a solve that would take more than a quarter of a 60 fps frame.
 */
export function autoAlternates(solveMs: number, { width, height }: LightGrid): boolean {
  return (solveMs * width * height) / 256 ** 2 > 4;
}

/**
 * Rays of length `length` in one pass, INCLUDING the extra row that acts as the
 * world's edge when it does not wrap. Storage is sized for it always, so a
 * boundary-mode change reallocates nothing.
 */
export function rayCount(cols: number, rows: number, length: number): number {
  return (cols / length) * (2 * length + 1) * (rows + 1);
}

/**
 * Effective lengths, in column widths, of a one-column step that rises 0 rows
 * and one that rises 1.
 *
 * A ray of slope s is a staircase of these two steps, (1-s) of one and s of the
 * other, while its true length per column is sqrt(1 + (q s)^2) for pixels `q`
 * times as tall as they are wide. No pair fits every slope, so this is the pair
 * with the least squared RELATIVE error -- 6% at worst for square pixels, under
 * 10% for the most stretched ones the grid allows.
 */
export function stepLengths(q: number): readonly [number, number] {
  let aa = 0, ab = 0, bb = 0, a = 0, b = 0;
  const n = 512;
  for (let i = 0; i < n; i++) {
    const s = (i + 0.5) / n;
    const length = Math.hypot(1, q * s);
    const u = (1 - s) / length;
    const v = s / length;
    aa += u * u; ab += u * v; bb += v * v; a += u; b += v;
  }
  const det = aa * bb - ab * ab;
  return [(a * bb - b * ab) / det, (b * aa - a * ab) / det];
}

/** How much of a ray that rises `rise` is made by a pair bent by `bend`. */
export function joinWeight(length: number, rise: number, bend: number): number {
  if (Math.abs(rise) > length || (rise - bend) % 2 !== 0) return 0;
  return bend === 0 ? 1 : Math.abs(bend) === 1 ? 0.5 : 0;
}

/** Where level `length`'s weights start in the table `coneTable` returns. */
export function coneOffset(length: number): number {
  return 2 * length - 2 + Math.log2(length);
}

/**
 * The angle each ray stands for, over the length of a step at its slope.
 *
 * Entry `coneOffset(L) + rise + L`, for L = 1, 2, 4 ... cols. The longest rays
 * take their angles from the geometry; shorter ones INHERIT theirs through the
 * joins, because a pair of points is weighed once, where the two halves
 * containing them meet, and has to weigh what the full-length lines through it do.
 *
 * With `radiance`, each angle counts for as much as there is light from it: what
 * `edgeLights.ts` needs for a light that shines one way. It is given the angle
 * from the direction of travel towards higher rows.
 */
export function coneTable(
  cols: number,
  q: number,
  radiance: (angle: number) => number = () => 1,
): Float32Array<ArrayBuffer> {
  const [flat, steep] = stepLengths(q);
  let level = new Float64Array(2 * cols + 1);
  const samples = 8;
  for (let i = 0; i < 2 * cols; i++) {
    for (let j = 0; j < samples; j++) {
      const f = (j + 0.5) / samples;
      const slope = (i + f) / cols - 1;
      const angle = q / (1 + (q * slope) ** 2) / cols / samples;
      const weight =
        (angle * radiance(Math.atan(q * slope))) / (flat + (steep - flat) * Math.abs(slope));
      level[i] = level[i]! + weight * (1 - f);
      level[i + 1] = level[i + 1]! + weight * f;
    }
  }
  const table = new Float32Array(coneOffset(cols) + 2 * cols + 1);
  for (let length = cols; ; length /= 2) {
    table.set(level, coneOffset(length));
    if (length === 1) return table;
    const half = length / 2;
    const next = new Float64Array(2 * half + 1);
    for (let rise = -half; rise <= half; rise++) {
      for (let bend = -1; bend <= 1; bend++) {
        const joined = 2 * rise + bend;
        next[rise + half] = next[rise + half]!
          + joinWeight(length, joined, bend) * (level[joined + length] ?? 0);
      }
    }
    level = next;
  }
}
