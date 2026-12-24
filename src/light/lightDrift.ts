/**
 * The Light settings that move other Light settings: Drift moves Offset, and each
 * static light's Orbit moves its Angle.
 *
 * They move the SETTING, not a hidden amount on top of it. So the slider shows where
 * the light is, stopping leaves it there, and a link or a preset made then says it.
 */

import type { Preferences } from '../prefs/preferences.ts';
import type { LightField } from './lightPresets.ts';

export interface Drift {
  readonly rate: LightField;
  /** What it moves, round and round from 0 to `turn`. */
  readonly moves: LightField;
  readonly turn: number;
  /** How far a rate of 1 goes in a second. */
  readonly perSecond: number;
  /** Set to 0 when there is nothing to see move. */
  readonly of?: LightField;
}

export const DRIFTS: readonly Drift[] = [
  { rate: 'lightDrift', moves: 'lightOffset', turn: 1, perSecond: 1 },
  // In turns per minute, of an angle in degrees.
  { rate: 'lightBarOrbit', moves: 'lightBarAngle', turn: 360, perSecond: 6, of: 'lightBar' },
  { rate: 'lightSunOrbit', moves: 'lightSunAngle', turn: 360, perSecond: 6, of: 'lightSun' },
];

/** A displayed frame, whatever the display, as everything else in the simulation. */
export const DRIFT_FRAME_S = 1 / 60;

/** Where they have got to. The same object when nothing moves. */
export function driftLight(
  prefs: Preferences,
  seconds: number,
  /** A setting the user has hold of, which stays where they put it. */
  held: string | null = null,
): Preferences {
  let next = prefs;
  for (const { rate, moves, turn, perSecond, of } of DRIFTS) {
    const by = prefs[rate] * perSecond * seconds;
    if (by === 0 || moves === held || (of !== undefined && prefs[of] === 0)) continue;
    const at = (((prefs[moves] + by) % turn) + turn) % turn;
    next = { ...next, [moves]: at };
  }
  return next;
}
