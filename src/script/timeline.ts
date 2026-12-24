/**
 * Script ticks and seconds, and the paths that are smoothed over seconds.
 *
 * Smoothing is in seconds and the rate that ties seconds to ticks is itself
 * scripted, so the (eased) rate is integrated once and everything maps through
 * it. The arithmetic is Autograd's (`web/script.js`).
 */

import { DRIFTS } from '../light/lightDrift.ts';
import type { CameraPose, Script, ScriptEvent, Value } from './script.ts';
import { isSmooth, parseField } from './script.ts';

/** A script second is this many frames, whatever display it plays on. */
export const SCRIPT_FPS = 60;

const STEP_S = 1 / 240;
const GRID_S = 1 / 60;
/** About 2.3 hours. */
const MAX_STEPS = 2_000_000;
const MIN_RATE = 1;
/** Steps in one frame, at any speed. A frame of these already takes a while. */
const MAX_FRAME_STEPS = 960;

const ease = (u: number): number => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));

/** The average rate over an ease from one to the other. */
function easedRate(from: number, to: number): number {
  const l0 = Math.log(from);
  const dl = Math.log(to) - l0;
  let sum = 0;
  for (let i = 0; i < 64; i++) sum += Math.exp(l0 + dl * ease((i + 0.5) / 64));
  return sum / 64;
}

/** One change a tick, the last winning, and none that change nothing. */
export function rateChanges(script: Script): { t: number; rate: number; up: boolean }[] {
  const out: { t: number; rate: number; up: boolean }[] = [];
  const first = Math.max(MIN_RATE, script.start.rate);
  for (const e of script.events) {
    if (e.k !== 'rate') continue;
    if (out.at(-1)?.t === e.t) out.pop();
    const before = out.at(-1)?.rate ?? first;
    const rate = Math.max(MIN_RATE, e.rate);
    if (rate !== before) out.push({ t: e.t, rate, up: rate > before });
  }
  return out;
}

/** The index of the last entry that is <= x, or 0. */
function findLast(list: ArrayLike<number>, x: number): number {
  let lo = 0;
  let hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (list[mid]! <= x) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * The rate as a function of script time.
 *
 * A change is eased over `smooth` seconds, evenly in octaves, and **always in the
 * slower rate's stretch of the script**. Speeding up starts at its tick; slowing
 * down is OVER by its tick, having started early enough. So the steps someone
 * slowed down to watch are watched slowly. Eased after its tick, slowing down
 * would race through exactly those.
 */
export class Timeline {
  private readonly tick: Float64Array;
  private readonly rate: Float64Array;

  constructor(script: Script, smooth: number, speed: number) {
    const perSecond = (rate: number): number =>
      Math.min(MAX_FRAME_STEPS, Math.max(MIN_RATE, rate) * speed) * SCRIPT_FPS;
    const changes = rateChanges(script).map((c) => ({ ...c, rate: perSecond(c.rate) }));
    const until = Math.max(script.end, 1);
    let r = perSecond(script.start.rate);
    let t = 0;
    let s = 0;
    let next = 0;
    let easing: { at: number; over: number; l0: number; dl: number } | null = null;
    const tick = [0];
    const rate = [r];
    const begin = (to: number, over: number): void => {
      if (over <= 0) {
        r = to;
        easing = null;
      } else {
        easing = { at: s, over, l0: Math.log(r), dl: Math.log(to) - Math.log(r) };
      }
    };
    while ((t < until || easing !== null) && tick.length < MAX_STEPS) {
      for (; next < changes.length; next++) {
        const c = changes[next]!;
        const left = c.t - t;
        if (c.up || smooth === 0) {
          if (left > 0) break;
          begin(c.rate, smooth);
          continue;
        }
        const average = easedRate(r, c.rate);
        if (left > smooth * average) break;
        begin(c.rate, left > 0 ? left / average : 0);
      }
      let after = r;
      const now = easing as { at: number; over: number; l0: number; dl: number } | null;
      if (now !== null) {
        const u = (s + STEP_S - now.at) / now.over;
        after = Math.exp(now.l0 + now.dl * ease(u));
        if (u >= 1) easing = null;
      }
      t += ((r + after) / 2) * STEP_S;
      s = tick.length * STEP_S;
      r = after;
      tick.push(t);
      rate.push(r);
    }
    this.tick = Float64Array.from(tick);
    this.rate = Float64Array.from(rate);
  }

  tickAt(sec: number): number {
    const last = this.tick.length - 1;
    const x = Math.max(0, sec) / STEP_S;
    if (x >= last) return this.tick[last]! + (x - last) * STEP_S * this.rate[last]!;
    const i = Math.floor(x);
    return this.tick[i]! + (this.tick[i + 1]! - this.tick[i]!) * (x - i);
  }

  secAt(tick: number): number {
    const last = this.tick.length - 1;
    const over = tick - this.tick[last]!;
    if (over >= 0) return last * STEP_S + over / this.rate[last]!;
    const i = findLast(this.tick, tick);
    const d = this.tick[i + 1]! - this.tick[i]!;
    return Math.max(0, (i + (d > 0 ? (tick - this.tick[i]!) / d : 0)) * STEP_S);
  }

  /** Steps per frame at a moment, as Physics Rate counts them. */
  stepsAt(sec: number): number {
    const i = Math.min(this.rate.length - 1, Math.max(0, Math.floor(sec / STEP_S)));
    return this.rate[i]! / SCRIPT_FPS;
  }
}

/**
 * A signal over seconds, smoothed without lag: the same low-pass forward and then
 * back. A step becomes a glide of about `smooth` seconds centred on it, and
 * anything slower passes where it was recorded.
 */
class Smoothed {
  private readonly from: number;
  private readonly n: number;
  private readonly grid: Float64Array;
  private readonly width: number;

  constructor(
    width: number,
    from: number,
    to: number,
    smooth: number,
    raw: (sec: number, out: Float64Array, at: number) => void,
  ) {
    this.width = width;
    this.from = from;
    this.n = Math.max(1, Math.ceil((to - from) / GRID_S) + 1);
    const g = new Float64Array(this.n * width);
    for (let i = 0; i < this.n; i++) raw(from + i * GRID_S, g, i * width);
    const a = 1 - Math.exp(-GRID_S / (smooth / 3));
    for (const dir of [1, -1]) {
      for (let k = 1; k < this.n; k++) {
        const i = dir > 0 ? k : this.n - 1 - k;
        for (let c = 0; c < width; c++) {
          const before = g[(i - dir) * width + c]!;
          g[i * width + c] = before + (g[i * width + c]! - before) * a;
        }
      }
    }
    this.grid = g;
  }

  at(sec: number, c: number): number {
    const x = Math.min(this.n - 1, Math.max(0, (sec - this.from) / GRID_S));
    const i = Math.min(this.n - 1, Math.floor(x));
    const j = Math.min(this.n - 1, i + 1);
    const a = this.grid[i * this.width + c]!;
    return a + (this.grid[j * this.width + c]! - a) * (x - i);
  }
}

/** The camera over seconds. Zoom goes in octaves, so that it feels even. */
export class CameraPath {
  private readonly sec: number[] = [0];
  private readonly keys: (readonly [number, number, number])[];
  private readonly smoothed: Smoothed | null;

  constructor(script: Script, timeline: Timeline, smooth: number) {
    const key = (p: CameraPose): readonly [number, number, number] => [p.x, p.y, Math.log(p.zoom)];
    this.keys = [key(script.start.cam)];
    for (const e of script.events) {
      if (e.k !== 'cam') continue;
      this.sec.push(timeline.secAt(e.t));
      this.keys.push(key(e));
    }
    this.smoothed =
      smooth > 0 && this.keys.length > 1
        ? new Smoothed(3, 0, this.sec.at(-1)! + 3 * smooth, smooth, (s, out, at) => {
            out.set(this.raw(s), at);
          })
        : null;
  }

  /** The samples joined straight. Of several at one time the last wins: a cut. */
  private raw(sec: number): readonly [number, number, number] {
    const i = findLast(this.sec, sec);
    const a = this.keys[i]!;
    const b = this.keys[i + 1];
    if (b === undefined) return a;
    const f = (sec - this.sec[i]!) / (this.sec[i + 1]! - this.sec[i]!);
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
  }

  at(sec: number): CameraPose {
    const s = this.smoothed;
    const [x, y, z] = s === null ? this.raw(sec) : [s.at(sec, 0), s.at(sec, 1), s.at(sec, 2)];
    return { x, y, zoom: Math.exp(z) };
  }
}

/**
 * One slider over seconds, held between the values it was given. Smoothed only
 * between jumps, so that a preset loaded halfway arrives whole.
 */
class SliderPath {
  private readonly from: number[] = [];
  private readonly parts: Smoothed[] = [];

  constructor(keys: readonly { sec: number; v: number; jump: boolean }[], smooth: number) {
    let i = 0;
    while (i < keys.length) {
      let j = i + 1;
      while (j < keys.length && !keys[j]!.jump) j++;
      const part = keys.slice(i, j);
      const secs = part.map((k) => k.sec);
      const begin = secs[0]!;
      const end = keys[j]?.sec ?? secs.at(-1)! + 3 * smooth;
      this.from.push(begin);
      this.parts.push(
        new Smoothed(1, begin, end, smooth, (s, out, at) => {
          out[at] = part[findLast(secs, s)]!.v;
        }),
      );
      i = j;
    }
  }

  at(sec: number): number {
    return this.parts[findLast(this.from, sec)]!.at(sec, 0);
  }
}

/** Every slider the script moves, by name, as a path to follow. */
export function sliderPaths(
  script: Script,
  timeline: Timeline,
  smooth: number,
): ReadonlyMap<string, SliderPath> {
  const paths = new Map<string, SliderPath>();
  if (smooth <= 0) return paths;
  type Key = { sec: number; v: number; jump: boolean };
  const keys = new Map<string, Key[]>();
  // A path would hold these still between the places they were put.
  const adrift = new Set(
    DRIFTS.filter(({ rate }) => {
      const f = `p.${rate}`;
      return (
        (script.start.values[f] ?? script.look.prefs[rate] ?? 0) !== 0 ||
        script.events.some((e) => e.k === 'set' && e.f === f && e.v !== 0)
      );
    }).map(({ moves }) => `p.${moves}`),
  );
  for (const e of script.events) {
    if (e.k !== 'set' || typeof e.v !== 'number' || !isSmooth(e.f)) continue;
    if (adrift.has(e.f)) continue;
    const start = script.start.values[e.f];
    if (typeof start === 'number') keys.set(e.f, [{ sec: 0, v: start, jump: false }]);
  }
  const push = (f: string, t: number, v: Value | undefined, jump: boolean): void => {
    if (typeof v === 'number') keys.get(f)?.push({ sec: timeline.secAt(t), v, jump });
  };
  for (const e of script.events as readonly ScriptEvent[]) {
    if (e.k === 'set') push(e.f, e.t, e.v, e.jump === true);
    if (e.k !== 'configs') continue;
    for (const f of keys.keys()) {
      const at = parseField(f)!;
      if (at.source === 'p') continue;
      const home: unknown = at.source === 'w' ? e.world : e.configs[at.index];
      push(f, e.t, (home as Record<string, Value> | undefined)?.[at.field], true);
    }
  }
  for (const [f, list] of keys) paths.set(f, new SliderPath(list, smooth));
  return paths;
}

export type { SliderPath };
