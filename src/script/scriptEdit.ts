/**
 * A script as a list someone can read: the events gathered into what the person
 * did, each of which can be moved to another tick or taken out.
 */

import type { Script, ScriptEvent, Value } from './script.ts';
import { parseField, settingOf } from './script.ts';
import { Timeline } from './timeline.ts';

export interface ScriptRow {
  readonly label: string;
  readonly detail: string;
  readonly from: number;
  readonly to: number;
  /** Which events of the script it is. */
  readonly events: readonly number[];
}

/** As long as a drag may pause and still be one: what the undo menu allows. */
const GAP_S = 1.5;

type Draft = { key: string; label: string; detail: string; from: number; to: number; events: number[] };

function show(path: string, v: Value | undefined): string {
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (typeof v !== 'number') return '';
  return settingOf(path)?.options[v] ?? String(Number(v.toPrecision(3)));
}

function labelOf(path: string): string {
  return settingOf(path)?.label ?? parseField(path)?.field ?? path;
}

const LAYER_LABEL = { walls: 'Walls', trails: 'Trails' } as const;
const VIEW_LABEL = { light: 'Light', trail: 'Trail Map', particles: 'Particles' } as const;

export function scriptRows(script: Script): ScriptRow[] {
  const { events } = script;
  const timeline = new Timeline(script, 0, 1);
  const rows: Draft[] = [];
  /** The row each kind of thing was last added to. */
  const open = new Map<string, Draft>();

  const add = (i: number, key: string, label: string, detail: string, extend: boolean): Draft => {
    const { t } = events[i]!;
    const row = extend ? open.get(key) : undefined;
    if (row !== undefined) {
      row.events.push(i);
      row.to = t;
      return row;
    }
    const made = { key, label, detail, from: t, to: t, events: [i] };
    rows.push(made);
    open.set(key, made);
    return made;
  };
  const soon = (key: string, t: number): boolean => {
    const row = open.get(key);
    return row !== undefined && timeline.secAt(t) - timeline.secAt(row.to) <= GAP_S;
  };

  // A preset picked is dozens of settings in one tick, and one thing to a person.
  const together = new Map<number, number>();
  for (const e of events) {
    if (e.k === 'set' && e.jump !== true) together.set(e.t, (together.get(e.t) ?? 0) + 1);
  }

  let pose: Extract<ScriptEvent, { k: 'cam' }> | Script['start']['cam'] = script.start.cam;
  const was = new Map<string, Value>(Object.entries(script.start.values));
  events.forEach((e, i) => {
    switch (e.k) {
      case 'cam': {
        // A move begins with a sample of where the camera stood.
        const starts = e.x === pose.x && e.y === pose.y && e.zoom === pose.zoom;
        add(i, 'cam', 'Camera', '', !starts).detail = `zoom ${e.zoom.toPrecision(3)}`;
        pose = e;
        break;
      }
      case 'set': {
        const at = `@${String(e.t)}`;
        if (e.jump === true) {
          add(i, `jump${at}`, 'New Behavior', '', true);
        } else if (together.get(e.t)! > 3) {
          const row = add(i, `many${at}`, 'Settings', '', true);
          row.detail = `${String(row.events.length)} at once`;
        } else {
          const from = show(e.f, was.get(e.f));
          const row = add(i, e.f, labelOf(e.f), `${from} →`, soon(e.f, e.t));
          row.detail = `${row.detail.split('→')[0]!}→ ${show(e.f, e.v)}`;
        }
        was.set(e.f, e.v);
        break;
      }
      case 'rate':
        add(i, 'rate', 'Physics Rate', '', soon('rate', e.t)).detail = `→ ${String(e.rate)}`;
        break;
      case 'shove':
        add(i, 'shove', 'Shove', '', open.has('shove'));
        if (e.strength === 0) open.delete('shove');
        else if (e.strength < 0) open.get('shove')!.label = 'Pull';
        break;
      case 'stroke': {
        const key = `stroke.${e.layer}.${String(e.erase)}`;
        add(i, key, LAYER_LABEL[e.layer], e.erase ? 'erase' : 'draw', soon(key, e.t));
        break;
      }
      case 'clear':
        add(i, 'clear', LAYER_LABEL[e.layer], 'clear', false);
        break;
      case 'view':
        add(i, 'view', 'View', VIEW_LABEL[e.mode], false);
        break;
      case 'cohort':
        add(i, 'cohort', 'Highlight', e.cohort < 0 ? 'none' : `cohort ${String(e.cohort)}`, soon('cohort', e.t))
          .detail = e.cohort < 0 ? 'none' : `cohort ${String(e.cohort)}`;
        break;
      case 'reset':
        add(i, 'reset', 'Reset', '', false);
        break;
      case 'configs':
        add(i, 'configs', 'Load Project', '', false);
        break;
    }
  });
  return rows;
}

export function withoutRow(script: Script, row: ScriptRow): Script {
  const gone = new Set(row.events);
  return { ...script, events: script.events.filter((_, i) => !gone.has(i)) };
}

/** Move a row to start at another tick, whole. The script grows if it has to. */
export function withRowAt(script: Script, row: ScriptRow, tick: number): Script {
  const by = Math.max(0, Math.trunc(tick)) - row.from;
  if (!Number.isFinite(by) || by === 0) return script;
  const moved = new Set(row.events);
  const events = script.events
    .map((e, i) => (moved.has(i) ? { ...e, t: e.t + by } : e))
    .sort((a, b) => a.t - b.t);
  return { ...script, events, end: Math.max(script.end, events.at(-1)!.t + 1) };
}

/** Cut or lengthen it. What came after the new end goes. */
export function withEnd(script: Script, end: number): Script {
  if (!Number.isFinite(end)) return script;
  const at = Math.max(1, Math.trunc(end));
  return { ...script, end: at, events: script.events.filter((e) => e.t < at) };
}
