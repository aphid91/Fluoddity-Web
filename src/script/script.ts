/**
 * Scripts: what someone did while a script was recording, each act stamped with
 * the physics step it took effect at, so that playing it back does the same
 * things to the same steps at any speed. After Autograd's `web/script.js`.
 *
 * Pure: no DOM, no GPU.
 *
 * ## Script time
 *
 * A script starts from a simulation reset, at tick 0, and a tick is one physics
 * step. **Not `frameCount`**: that goes back to zero whenever the simulation
 * restarts, which adopting a child does by default. Resets are events like any
 * other and the ticks run on through them.
 *
 * An event at tick t takes effect before the step that makes t + 1. Several may
 * share a tick, and everything done while paused does.
 *
 * ## What is in one
 *
 * RESULTS, not commands. Adopting a cohort is recorded as the rule it gave, not as
 * a click on a particle: simulations drift apart between machines, and the child
 * must not. For the same reason resets are recorded rather than inferred, so the
 * viewer's own "reset on behavior change" does not matter.
 *
 * A setting is named by where it lives: `c0.mutationScale` (config 0),
 * `w.trailDiffusion` (world), `p.brightness` (preference).
 */

import type { SimulationConfig, WorldSettings } from '../particleSystem/config.ts';
import type { Project } from '../project/project.ts';
import { DEFAULT_PREFERENCES, type PreferenceKey, type Preferences } from '../prefs/preferences.ts';
import { LIGHT_FIELDS } from '../light/lightPresets.ts';
import type { CameraMode } from '../camera/cameraState.ts';
import type { BrushMode, FieldLayer } from '../strafeField/fieldLayer.ts';
import { CONFIG, GATED, PREFS, SLIDER, type Setting, WORLD, settingFor } from '../ui/settingsSpec.ts';

/** Where the camera is. The view is not here: it does not glide. */
export interface CameraPose {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export type Value = number | boolean | readonly number[];

/** One segment of a wall or trail stroke, and the brush it was made with. */
export interface Stroke {
  readonly layer: FieldLayer;
  readonly uv: readonly [number, number];
  readonly from: readonly [number, number];
  readonly erase: boolean;
  readonly size: number;
  readonly power: number;
  readonly mode: BrushMode;
  readonly angle: number;
  readonly gain: number;
}

export type ScriptEvent =
  | ({ readonly t: number; readonly k: 'cam' } & CameraPose)
  | { readonly t: number; readonly k: 'view'; readonly mode: CameraMode }
  /** The physics rate, in steps per frame. */
  | { readonly t: number; readonly k: 'rate'; readonly rate: number }
  | {
      readonly t: number;
      readonly k: 'set';
      readonly f: string;
      readonly v: Value;
      /** Part of a change of behavior or a load, so never glided to. */
      readonly jump?: true;
    }
  /** The whole buffer, when its LENGTH changed and `set` cannot say so. */
  | {
      readonly t: number;
      readonly k: 'configs';
      readonly configs: readonly SimulationConfig[];
      readonly world: WorldSettings;
    }
  | { readonly t: number; readonly k: 'reset' }
  /** The highlighted cohort; -1 for none. */
  | { readonly t: number; readonly k: 'cohort'; readonly cohort: number }
  /** A shove that lasts until the next one; strength 0 lets go. */
  | {
      readonly t: number;
      readonly k: 'shove';
      readonly x: number;
      readonly y: number;
      readonly strength: number;
      readonly size: number;
    }
  | ({ readonly t: number; readonly k: 'stroke' } & Stroke)
  | { readonly t: number; readonly k: 'clear'; readonly layer: FieldLayer };

export interface ScriptStart {
  readonly cam: CameraPose;
  readonly rate: number;
  /** What every setting the script touches was, before it did. */
  readonly values: Readonly<Record<string, Value>>;
  /** The walls and trails there were, as the strokes that made them. */
  readonly field: readonly Stroke[];
}

/**
 * The preferences that decide the picture, and the view. They are not saved with a
 * project, so the script carries them: without it, a project shared with a script
 * would play in whatever view the viewer had.
 */
export interface ScriptLook {
  readonly view: CameraMode;
  readonly prefs: Readonly<Record<string, number | boolean>>;
}

export interface Script {
  readonly start: ScriptStart;
  readonly look: ScriptLook;
  readonly events: readonly ScriptEvent[];
  /** Its length, in ticks. */
  readonly end: number;
}

/** What a project keeps of its scripting: the script, and how it is played. */
export interface Scripting {
  /** The Scripting checkbox. While it is off, the script does nothing. */
  readonly enabled: boolean;
  readonly script: Script | null;
  /** Seconds each kind of change is eased over; 0 plays it as it was recorded. */
  readonly smoothCamera: number;
  readonly smoothSliders: number;
  readonly smoothRate: number;
  /** Play Script's speed. A video has its own. */
  readonly speed: number;
  readonly loop: boolean;
}

export const NO_SCRIPTING: Scripting = Object.freeze({
  enabled: false,
  script: null,
  smoothCamera: 0.5,
  smoothSliders: 0.5,
  smoothRate: 0.5,
  speed: 1,
  loop: false,
});

export const MAX_SMOOTHING = 60;
export const MIN_SPEED = 0.1;
export const MAX_SPEED = 32;

// -- settings a script can hold ----------------------------------------------

/** The preferences a script records. Not the ones about the machine or the editor. */
export const SCRIPT_PREFS: readonly PreferenceKey[] = [
  'brightness',
  'tonemapSoftness',
  'motionBlurSamples',
  'bloomEnabled',
  'bloomThreshold',
  'bloomIntensity',
  'bloomRadius',
  'fieldOpacity',
  'fieldAlwaysShow',
  'trailsAlwaysShow',
  'wallsStrength',
  'trailsStrength',
  ...LIGHT_FIELDS.filter((f) => f !== 'lightQuality' && f !== 'lightAlternate'),
];

/** Of those, the ones that travel with a script nobody touched them in. */
const LOOK_PREFS = SCRIPT_PREFS.filter((f) => f !== 'motionBlurSamples');

export function lookOf(prefs: Preferences, view: CameraMode): ScriptLook {
  return { view, prefs: Object.fromEntries(LOOK_PREFS.map((f) => [f, prefs[f]])) };
}

/** `c0.mutationScale` in parts, or null for a name that is not one of ours. */
export function parseField(
  path: string,
): { readonly source: 'c' | 'w' | 'p'; readonly index: number; readonly field: string } | null {
  const m = /^(?:c(\d+)|([wp]))\.([A-Za-z]\w*)$/.exec(path);
  if (m === null) return null;
  return { source: (m[2] ?? 'c') as 'c' | 'w' | 'p', index: Number(m[1] ?? 0), field: m[3]! };
}

export function settingOf(path: string): Setting | null {
  const at = parseField(path);
  if (at === null) return null;
  return settingFor(at.source === 'c' ? CONFIG : at.source === 'w' ? WORLD : PREFS, at.field);
}

/** Whether Slider Smoothing eases it: a slider over real numbers, and nothing else. */
export function isSmooth(path: string): boolean {
  const setting = settingOf(path);
  return setting !== null && (setting.kind === SLIDER || setting.kind === GATED);
}

/** What a script sees of the app: everything a `set` can name. */
export interface Settings {
  readonly project: Project;
  readonly prefs: Preferences;
}

export function readField({ project, prefs }: Settings, path: string): Value | undefined {
  const at = parseField(path);
  if (at === null) return undefined;
  const home: unknown =
    at.source === 'c' ? project.configs[at.index] : at.source === 'w' ? project.world : prefs;
  return (home as Record<string, Value> | undefined)?.[at.field];
}

/** Several settings changed at once. The parts nothing changed keep their identity. */
export function withFields(from: Settings, values: Iterable<readonly [string, Value]>): Settings {
  let configs: SimulationConfig[] | null = null;
  let world: WorldSettings | null = null;
  let prefs: Preferences | null = null;
  for (const [path, value] of values) {
    const at = parseField(path);
    // A field that is gone, or a config the project no longer has.
    if (at === null) continue;
    if (at.source === 'p') {
      if ((prefs ?? from.prefs)[at.field as PreferenceKey] === value) continue;
      prefs = { ...(prefs ?? from.prefs), [at.field]: value };
    } else if (at.source === 'w') {
      if (readField(from, path) === value && world === null) continue;
      world = { ...(world ?? from.project.world), [at.field]: value };
    } else {
      const config = (configs ?? from.project.configs)[at.index];
      if (config === undefined || (config as unknown as Record<string, Value>)[at.field] === value) continue;
      configs ??= from.project.configs.slice();
      configs[at.index] = { ...config, [at.field]: value };
    }
  }
  return {
    prefs: prefs ?? from.prefs,
    project:
      configs === null && world === null
        ? from.project
        : Object.freeze({
            ...from.project,
            configs: configs ?? from.project.configs,
            world: world ?? from.project.world,
          }),
  };
}

// -- the state at the start ----------------------------------------------------

/**
 * The settings a script starts from: the live ones, with the script's look and
 * whatever it goes on to change. So a project edited since plays with the edits.
 */
export function startSettings(script: Script, live: Settings): Settings {
  const look = Object.entries(script.look.prefs).map(([f, v]) => [`p.${f}`, v] as const);
  return withFields(live, [...look, ...Object.entries(script.start.values)]);
}

export function settingsEqual(a: Value, b: Value): boolean {
  if (typeof a !== 'object' || typeof b !== 'object') return a === b;
  return a === b || (a.length === b.length && a.every((v, i) => v === b[i]));
}

/** The defaults, for a look or a value that is missing or no good. */
export const DEFAULT_LOOK = lookOf(DEFAULT_PREFERENCES, 'particles');
