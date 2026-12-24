/**
 * Writes a script down while it happens.
 *
 * It WATCHES rather than being told: once a frame it compares what the app holds
 * now with what it held before, so a slider, an undo, a preset, the gamepad and a
 * command added next year are all recorded without knowing about scripts. The three
 * things that leave no state behind to compare are reported instead: a reset, a
 * stroke, and how far the physics went.
 */

import type { ShoveState } from '../particleSystem/uniforms.ts';
import { DRIFTS } from '../light/lightDrift.ts';
import type { Preferences } from '../prefs/preferences.ts';
import type { CameraMode } from '../camera/cameraState.ts';
import type { FieldLayer } from '../strafeField/fieldLayer.ts';
import { ruleChanged } from '../project/project.ts';
import {
  type CameraPose,
  SCRIPT_PREFS,
  type Script,
  type ScriptEvent,
  type Settings,
  type Stroke,
  type Value,
  lookOf,
  parseField,
  readField,
  settingsEqual,
} from './script.ts';

/** The camera is sampled at most this often while it moves. */
export const CAMERA_SAMPLE_MS = 125;

export interface Watched extends Settings {
  readonly cam: CameraPose;
  readonly view: CameraMode;
  readonly cohort: number;
}

const samePose = (a: CameraPose, b: CameraPose): boolean =>
  a.x === b.x && a.y === b.y && a.zoom === b.zoom;

export class ScriptRecorder {
  private readonly first: Watched;
  private readonly field: readonly Stroke[];
  private readonly events: ScriptEvent[] = [];
  private last: Watched;
  private shoving = false;
  private ticks = 0;

  /** The last camera sample taken, and where the camera was a frame ago. */
  private sampled: { pose: CameraPose; ms: number };
  private seen: { pose: CameraPose; t: number };

  /** `field` is what is already drawn. The simulation is reset just before. */
  constructor(now: Watched, field: readonly Stroke[]) {
    this.first = now;
    this.last = now;
    this.field = field;
    this.sampled = { pose: now.cam, ms: -Infinity };
    this.seen = { pose: now.cam, t: 0 };
  }

  get tick(): number {
    return this.ticks;
  }

  get count(): number {
    return this.events.length;
  }

  /** The app as it stands before this frame's physics. */
  observe(now: Watched, ms: number): void {
    const t = this.ticks;
    const before = this.last;
    this.last = now;
    if (now.project !== before.project) this.compareProjects(before, now);
    if (now.prefs !== before.prefs) {
      for (const field of SCRIPT_PREFS) {
        if (now.prefs[field] !== before.prefs[field]) this.set(`p.${field}`, now.prefs[field]);
      }
      // Where Drift had carried its setting to when it was changed. A replay at another
      // speed gets there in another time.
      for (const { rate, moves } of DRIFTS) {
        if (now.prefs[rate] !== before.prefs[rate]) this.set(`p.${moves}`, now.prefs[moves]);
      }
      const rate = now.prefs.physicsSteps;
      if (rate !== before.prefs.physicsSteps) this.push({ t, k: 'rate', rate });
    }
    if (now.view !== before.view) this.push({ t, k: 'view', mode: now.view });
    if (now.cohort !== before.cohort) this.push({ t, k: 'cohort', cohort: now.cohort });
    this.watchCamera(now.cam, ms);
  }

  /** The preferences after the light has drifted, which a replay does by itself. */
  drifted(prefs: Preferences): void {
    this.last = { ...this.last, prefs };
  }

  private watchCamera(pose: CameraPose, ms: number, force = false): void {
    if (!samePose(pose, this.sampled.pose) && (force || ms - this.sampled.ms >= CAMERA_SAMPLE_MS)) {
      // Setting off again after standing still: samples are joined straight, so
      // without this the camera would drift all through the time it stood.
      if (!force && samePose(this.seen.pose, this.sampled.pose)) {
        this.push({ t: this.seen.t, k: 'cam', ...this.seen.pose });
      }
      this.push({ t: force ? this.seen.t : this.ticks, k: 'cam', ...pose });
      this.sampled = { pose, ms };
    }
    this.seen = { pose, t: this.ticks };
  }

  private compareProjects(before: Settings, now: Settings): void {
    const { configs, world } = now.project;
    if (configs.length !== before.project.configs.length) {
      this.push({ t: this.ticks, k: 'configs', configs, world });
      return;
    }
    const jump = ruleChanged(before.project, now.project);
    const compare = (prefix: string, a: object, b: object): void => {
      if (a === b) return;
      for (const [field, v] of Object.entries(b) as [string, Value][]) {
        const f = `${prefix}.${field}`;
        if (parseField(f) === null) continue;
        if (!settingsEqual((a as Record<string, Value>)[field]!, v)) this.set(f, v, jump);
      }
    };
    configs.forEach((config, i) => {
      compare(`c${i}`, before.project.configs[i]!, config);
    });
    compare('w', before.project.world, world);
  }

  private set(f: string, v: Value, jump = false): void {
    this.push({ t: this.ticks, k: 'set', f, v, ...(jump ? { jump } : {}) });
  }

  /** Of the same thing twice in one tick, as when paused, only the last counts. */
  private push(event: ScriptEvent): void {
    if (event.k !== 'stroke' && event.k !== 'reset' && event.k !== 'clear') {
      for (let i = this.events.length - 1; i >= 0 && this.events[i]!.t === event.t; i--) {
        const old = this.events[i]!;
        // Not past a load, which would undo what is moved above it.
        if (old.k === 'configs') break;
        if (old.k !== event.k || (old.k === 'set' && old.f !== (event as typeof old).f)) continue;
        this.events.splice(i, 1);
        break;
      }
    }
    this.events.push(event);
  }

  reset(): void {
    this.push({ t: this.ticks, k: 'reset' });
  }

  stroke(stroke: Stroke): void {
    this.push({ t: this.ticks, k: 'stroke', ...stroke });
  }

  clear(layer: FieldLayer): void {
    this.push({ t: this.ticks, k: 'clear', layer });
  }

  /** This frame ran `steps` of physics under this shove. */
  advance(steps: number, shove: ShoveState | null): void {
    if (shove !== null) {
      const [x, y] = shove.center;
      const { strength, size } = shove;
      this.push({ t: this.ticks, k: 'shove', x, y, strength, size });
    } else if (this.shoving) {
      this.push({ t: this.ticks, k: 'shove', x: 0, y: 0, strength: 0, size: 1 });
    }
    this.shoving = shove !== null;
    this.ticks += steps;
  }

  finish(): Script {
    this.watchCamera(this.last.cam, 0, true);
    const values: Record<string, Value> = {};
    const touch = (f: string): void => {
      const v = readField(this.first, f);
      if (v !== undefined) values[f] ??= v;
    };
    for (const e of this.events) {
      if (e.k === 'set') touch(e.f);
      if (e.k !== 'configs') continue;
      // It replaces everything, so everything has to be there to start from.
      this.first.project.configs.forEach((config, i) => {
        for (const field of Object.keys(config)) touch(`c${i}.${field}`);
      });
      for (const field of Object.keys(this.first.project.world)) touch(`w.${field}`);
    }
    return {
      start: {
        cam: this.first.cam,
        rate: this.first.prefs.physicsSteps,
        values,
        field: this.field,
      },
      look: lookOf(this.first.prefs, this.first.view),
      // A camera sample can be one frame older than what was written down before it.
      events: this.events.slice().sort((a, b) => a.t - b.t),
      end: this.ticks,
    };
  }
}
