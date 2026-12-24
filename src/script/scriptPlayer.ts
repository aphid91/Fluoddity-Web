/**
 * Plays a script: says, a frame at a time, how much physics to run, what to change
 * before which step of it, and where the camera and the sliders are.
 *
 * It holds the settings the script has arrived at, starting from the live ones, and
 * touches nothing itself. The Orchestrator carries out what it says.
 */

import {
  type CameraPose,
  type Script,
  type ScriptEvent,
  type Scripting,
  type Settings,
  type Value,
  startSettings,
  withFields,
} from './script.ts';
import { driftLight } from '../light/lightDrift.ts';
import { CameraPath, SCRIPT_FPS, type SliderPath, Timeline, sliderPaths } from './timeline.ts';

/** A run of steps with nothing to do between them. */
export interface Segment {
  /** What takes effect before the first of the steps. */
  readonly events: readonly ScriptEvent[];
  readonly steps: number;
}

export interface FramePlan {
  readonly steps: number;
  /** At least one, and only one while there are no steps. */
  readonly segments: readonly Segment[];
  readonly cam: CameraPose;
}

export type Smoothing = Pick<Scripting, 'smoothCamera' | 'smoothSliders' | 'smoothRate'>;

/** A script's length in seconds, eased and at this speed. */
export function scriptSeconds(script: Script, smoothRate: number, speed: number): number {
  return new Timeline(script, smoothRate, speed).secAt(script.end);
}

export class ScriptPlayer {
  readonly script: Script;
  readonly timeline: Timeline;
  private readonly camera: CameraPath;
  private readonly sliders: ReadonlyMap<string, SliderPath>;
  private readonly begin: Settings;
  private now: Settings;
  /** Script frames played, sixtieths of a second. Not always a whole number. */
  private frames = 0;
  private ticks = 0;
  private next = 0;

  constructor(script: Script, live: Settings, smoothing: Smoothing, speed: number) {
    this.script = script;
    this.timeline = new Timeline(script, smoothing.smoothRate, speed);
    this.camera = new CameraPath(script, this.timeline, smoothing.smoothCamera);
    this.sliders = sliderPaths(script, this.timeline, smoothing.smoothSliders);
    this.begin = startSettings(script, live);
    this.now = this.begin;
  }

  get settings(): Settings {
    return this.now;
  }

  get tick(): number {
    return this.ticks;
  }

  get finished(): boolean {
    return this.ticks >= this.script.end;
  }

  /** Back to the first tick, for a loop. */
  rewind(): void {
    this.frames = 0;
    this.ticks = 0;
    this.next = 0;
    this.now = this.begin;
  }

  /** Go on by `frames` sixtieths of a second. */
  advance(frames: number): FramePlan {
    const from = this.ticks;
    this.frames += frames;
    const sec = this.frames / SCRIPT_FPS;
    const steps = Math.max(0, Math.floor(this.timeline.tickAt(sec) + 1e-6) - from);
    this.ticks = from + steps;

    // The sliders are moved once a frame, like someone dragging them would.
    const eased: [string, Value][] = [];
    for (const [f, path] of this.sliders) eased.push([f, path.at(sec)]);
    const rate = Math.round(this.timeline.stepsAt(sec));
    eased.push(['p.physicsSteps', rate]);
    this.now = withFields(this.now, eased);

    const { events } = this.script;
    const segments: { events: ScriptEvent[]; steps: number }[] = [{ events: [], steps }];
    let at = from;
    while (this.next < events.length && events[this.next]!.t < this.ticks) {
      const event = events[this.next++]!;
      if (event.k === 'cam' || event.k === 'rate') continue;
      if (event.t > at && !this.isEased(event)) {
        const open = segments.at(-1)!;
        const run = event.t - at;
        segments.push({ events: [], steps: open.steps - run });
        open.steps = run;
        at = event.t;
      }
      if (!this.isEased(event)) segments.at(-1)!.events.push(event);
    }
    return { steps, segments, cam: this.camera.at(sec) };
  }

  /** Let the light drift, as it does when nothing is playing. */
  drift(frames: number): void {
    this.now = { ...this.now, prefs: driftLight(this.now.prefs, frames / SCRIPT_FPS) };
  }

  /** A slider being smoothed follows its path instead, but a jump is a jump. */
  private isEased(event: ScriptEvent): boolean {
    return event.k === 'set' && event.jump !== true && this.sliders.has(event.f);
  }

  /** Take an event's settings on. The Orchestrator does the rest of them. */
  apply(events: readonly ScriptEvent[]): Settings {
    for (const e of events) {
      if (e.k === 'set') this.now = withFields(this.now, [[e.f, e.v]]);
      if (e.k !== 'configs') continue;
      const { configs, world } = e;
      const selected = Math.min(this.now.project.selected, configs.length - 1);
      this.now = {
        prefs: this.now.prefs,
        project: Object.freeze({ ...this.now.project, configs, world, selected }),
      };
    }
    return this.now;
  }
}
