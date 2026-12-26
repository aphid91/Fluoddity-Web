/**
 * Scripting as it is saved: the `scripting` block of a project document, a file of
 * its own, and what goes into a link.
 *
 * Reading never throws. A script comes from a stranger's link as easily as from a
 * save, so whatever is malformed is dropped, and only that.
 */

import { strFromU8, strToU8, unzlibSync, zlibSync } from 'fflate';

import { CAMERA_MODES, MAX_ZOOM, MIN_ZOOM } from '../camera/cameraState.ts';
import { fromDocument, toDocument } from '../config/persistence.ts';
import { makeSimulationConfig, makeWorldSettings } from '../particleSystem/config.ts';
import { coerce, upgradeLight } from '../prefs/preferences.ts';
import { BRUSH_MODES, FIELD_LAYERS } from '../strafeField/fieldLayer.ts';
import { CHOICE, INT } from '../ui/settingsSpec.ts';
import {
  type CameraPose,
  DEFAULT_LOOK,
  MAX_SMOOTHING,
  MAX_SPEED,
  MIN_SPEED,
  NO_SCRIPTING,
  SCRIPT_PREFS,
  type Script,
  type ScriptEvent,
  type ScriptLook,
  type Scripting,
  type Stroke,
  type Value,
  parseField,
  settingOf,
} from './script.ts';

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const clamped = (v: unknown, lo: number, hi: number, fallback: number): number =>
  isNumber(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
const oneOf = <T extends string>(v: unknown, all: readonly T[]): T | null =>
  all.find((x) => x === v) ?? null;

/** Seven figures: finer than anyone can point, and much shorter. */
const short = (v: number): number => Number(v.toPrecision(7));

// -- rules ---------------------------------------------------------------------

const RULE_LENGTH = 80;

/** A rule as its bytes. It is float32, and prints as four times as much. */
function packValue(v: Value): unknown {
  if (typeof v !== 'object') return v;
  if (v.some((x) => Math.fround(x) !== x)) return v;
  const bytes = new Uint8Array(new Float32Array(v).buffer);
  return btoa(String.fromCharCode(...bytes));
}

function unpackRule(v: unknown): readonly number[] | null {
  let rule: unknown = v;
  if (typeof v === 'string') {
    try {
      const bytes = Uint8Array.from(atob(v), (c) => c.charCodeAt(0));
      rule = [...new Float32Array(bytes.buffer)];
    } catch {
      return null;
    }
  }
  return Array.isArray(rule) && rule.length === RULE_LENGTH && rule.every(isNumber) ? rule : null;
}

/** Something of each field's type, to tell what a value may be. */
const DEFAULTS = {
  c: makeSimulationConfig({
    cohorts: 1,
    mutationSeed: 0,
    sensorGain: 0,
    sensorAngle: 0,
    sensorDistance: 0,
    mutationScale: 0,
    globalForceMult: 0,
    drag: 0,
    strafePower: 0,
    axialForce: 0,
    lateralForce: 0,
    hazardRate: 0,
  }) as unknown as Record<string, Value>,
  w: makeWorldSettings() as unknown as Record<string, Value>,
};

/** A setting's value, or null for one it cannot hold. */
function readValue(path: string, v: unknown): Value | null {
  const at = parseField(path);
  if (at === null) return null;
  if (at.source === 'p') {
    const key = SCRIPT_PREFS.find((f) => f === at.field);
    if (key === undefined) return null;
    v = coerce(key, v);
  } else {
    if (!Object.hasOwn(DEFAULTS[at.source], at.field)) return null;
    const like = DEFAULTS[at.source][at.field];
    if (typeof like === 'object') return unpackRule(v);
    if (typeof v !== typeof like) return null;
  }
  if (typeof v === 'boolean') return v;
  if (!isNumber(v)) return null;
  const setting = settingOf(path);
  if (setting?.kind === CHOICE && !(Number.isInteger(v) && v >= 0 && v < setting.options.length)) {
    return null;
  }
  if (setting?.kind === INT && !(Number.isInteger(v) && v >= 1)) return null;
  return v;
}

function readValues(raw: unknown): Record<string, Value> {
  const out: Record<string, Value> = {};
  for (const [f, v] of Object.entries(isObject(raw) ? raw : {})) {
    const value = readValue(f, v);
    if (value !== null) out[f] = value;
  }
  return out;
}

// -- strokes -------------------------------------------------------------------

const BRUSH = ['layer', 'erase', 'size', 'power', 'mode', 'angle', 'gain'] as const;

/**
 * A stroke is dozens of segments a second, each starting where the last ended and
 * made with the same brush, so each says only what is different.
 */
function strokeWriter(): (s: Stroke) => Json {
  let last: Stroke | null = null;
  return (s) => {
    const out: Json = { uv: s.uv.map(short) };
    if (last === null || s.from[0] !== last.uv[0] || s.from[1] !== last.uv[1]) {
      out['from'] = s.from.map(short);
    }
    for (const key of BRUSH) if (s[key] !== last?.[key]) out[key] = s[key];
    last = s;
    return out;
  };
}

function strokeReader(): (raw: Json) => Stroke | null {
  let last: Stroke | null = null;
  const point = (v: unknown): readonly [number, number] | null =>
    Array.isArray(v) && isNumber(v[0]) && isNumber(v[1]) ? [v[0], v[1]] : null;
  return (raw) => {
    const uv = point(raw['uv']);
    const from = point(raw['from']) ?? last?.uv;
    const all: Json = { ...last, ...raw };
    const layer = oneOf(all['layer'], FIELD_LAYERS);
    const mode = oneOf(all['mode'], BRUSH_MODES);
    const { size, power, angle, gain } = all;
    if (uv === null || from === undefined || layer === null || mode === null) return null;
    if (!isNumber(size) || !isNumber(power) || !isNumber(angle) || !isNumber(gain)) return null;
    last = { uv, from, layer, mode, erase: all['erase'] === true, size, power, angle, gain };
    return last;
  };
}

// -- the script ----------------------------------------------------------------

const writePose = (p: CameraPose): Json => ({ x: short(p.x), y: short(p.y), zoom: short(p.zoom) });

function readPose(raw: unknown): CameraPose | null {
  if (!isObject(raw)) return null;
  const { x, y, zoom } = raw;
  if (!isNumber(x) || !isNumber(y) || !isNumber(zoom)) return null;
  return { x, y, zoom: Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom)) };
}

function writeEvent(e: ScriptEvent, stroke: (s: Stroke) => Json): Json {
  const { t, k } = e;
  switch (e.k) {
    case 'cam':
      return { t, k, ...writePose(e) };
    case 'stroke':
      return { t, k, ...stroke(e) };
    case 'shove':
      return {
        t, k, x: short(e.x), y: short(e.y), strength: short(e.strength), size: short(e.size),
      };
    case 'set':
      return { ...e, v: packValue(e.v) };
    case 'configs':
      return { t, k, project: toDocument(e.configs, e.world) };
    default:
      return { ...e };
  }
}

function readEvent(raw: Json, stroke: (raw: Json) => Stroke | null): ScriptEvent | null {
  const { t, k } = raw;
  if (!isNumber(t) || t < 0 || !Number.isInteger(t)) return null;
  switch (k) {
    case 'cam': {
      const pose = readPose(raw);
      return pose && { t, k, ...pose };
    }
    case 'view': {
      const mode = oneOf(raw['mode'], CAMERA_MODES);
      return mode && { t, k, mode };
    }
    case 'rate':
      return isNumber(raw['rate']) ? { t, k, rate: raw['rate'] } : null;
    case 'set': {
      const f = String(raw['f']);
      const v = readValue(f, raw['v']);
      return v === null ? null : { t, k, f, v, ...(raw['jump'] === true ? { jump: true } : {}) };
    }
    case 'configs':
      try {
        const { configs, world } = fromDocument(raw['project'], 'script');
        return { t, k, configs, world };
      } catch {
        return null;
      }
    case 'reset':
      return { t, k };
    case 'cohort':
      return Number.isInteger(raw['cohort']) ? { t, k, cohort: raw['cohort'] as number } : null;
    case 'shove': {
      const { x, y, strength, size } = raw;
      if (!isNumber(x) || !isNumber(y) || !isNumber(strength) || !isNumber(size)) return null;
      return { t, k, x, y, strength, size };
    }
    case 'stroke': {
      const s = stroke(raw);
      return s && { t, k, ...s };
    }
    case 'clear': {
      const layer = oneOf(raw['layer'], FIELD_LAYERS);
      return layer && { t, k, layer };
    }
    default:
      return null; // A newer version's.
  }
}

export function writeScript(script: Script): Json {
  const { start, look, events, end } = script;
  const packed = Object.entries(start.values).map(([f, v]) => [f, packValue(v)] as const);
  return {
    start: {
      cam: writePose(start.cam),
      rate: start.rate,
      values: Object.fromEntries(packed),
      field: start.field.map(strokeWriter()),
    },
    look,
    events: ((stroke) => events.map((e) => writeEvent(e, stroke)))(strokeWriter()),
    end,
  };
}

export function readScript(raw: unknown): Script | null {
  if (!isObject(raw) || !isObject(raw['start'])) return null;
  const { start } = raw as { start: Json };
  const cam = readPose(start['cam']);
  if (cam === null) return null;
  const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObject) : []);
  const present = <T>(v: T | null): v is T => v !== null;
  const stroke = strokeReader();
  const events = list(raw['events'])
    .map((e) => readEvent(e, stroke))
    .filter(present)
    .sort((a, b) => a.t - b.t);

  const values = readValues(start['values']);
  const rawLook = isObject(raw['look']) ? raw['look'] : {};
  const prefs: Record<string, number | boolean> = { ...DEFAULT_LOOK.prefs };
  const saved = upgradeLight(isObject(rawLook['prefs']) ? rawLook['prefs'] : {});
  for (const [f, v] of Object.entries(saved)) {
    const value = readValue(`p.${f}`, v);
    if (Object.hasOwn(prefs, f) && value !== null && typeof value !== 'object') prefs[f] = value;
  }
  const look: ScriptLook = { view: oneOf(rawLook['view'], CAMERA_MODES) ?? 'particles', prefs };
  return {
    start: {
      cam,
      rate: clamped(start['rate'], 1, Infinity, 1),
      values,
      field: list(start['field']).map(strokeReader()).filter(present),
    },
    look,
    events,
    end: Math.max(1, events.at(-1)?.t ?? 0, Math.trunc(clamped(raw['end'], 0, 1e12, 0))),
  };
}

// -- the block in a project ----------------------------------------------------

/** What a project document gets, or null when there is nothing to say. */
export function writeScripting(s: Scripting): unknown | null {
  if (!s.enabled && s.script === null) return null;
  return { ...s, script: s.script === null ? null : writeScript(s.script) };
}

export function readScripting(raw: unknown): Scripting {
  // A copy: each project's is its own, and is told from another's by identity.
  if (!isObject(raw)) return { ...NO_SCRIPTING };
  const smooth = (key: 'smoothCamera' | 'smoothSliders' | 'smoothRate'): number =>
    clamped(raw[key], 0, MAX_SMOOTHING, NO_SCRIPTING[key]);
  return {
    enabled: raw['enabled'] === true,
    script: readScript(raw['script']),
    smoothCamera: smooth('smoothCamera'),
    smoothSliders: smooth('smoothSliders'),
    smoothRate: smooth('smoothRate'),
    speed: clamped(raw['speed'], MIN_SPEED, MAX_SPEED, 1),
    loop: raw['loop'] === true,
  };
}

// -- in a link, and in a file ----------------------------------------------------

/** Compressed, for a link. Url-safe base64 without its padding. */
export function packScripting(document: unknown): string {
  const bytes = zlibSync(strToU8(JSON.stringify(document)), { level: 9 });
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** What was packed. Throws when it is damaged. */
export function unpackScripting(text: string): unknown {
  const bytes = Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
    c.charCodeAt(0),
  );
  return JSON.parse(strFromU8(unzlibSync(bytes)));
}

const FILE_FORMAT = 'fluoddity-script';

export function scriptFile(name: string, scripting: Scripting): string {
  return JSON.stringify({ format: FILE_FORMAT, version: 1, name, ...(writeScripting(scripting) as Json) });
}

/** A script file read back, or null if it is not one with a script in it. */
export function parseScriptFile(text: string): { name: string; scripting: Scripting } | null {
  try {
    const raw: unknown = JSON.parse(text);
    if (!isObject(raw) || raw['format'] !== FILE_FORMAT) return null;
    const scripting = readScripting(raw);
    return scripting.script === null ? null : { name: String(raw['name'] ?? ''), scripting };
  } catch {
    return null;
  }
}
