import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_PREFERENCES } from '../prefs/preferences.ts';
import { settingFor, PREFS } from '../ui/settingsSpec.ts';
import { DRIFTS, driftLight } from './lightDrift.ts';

const near = (a: number, b: number): void => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

test('drift moves the offset itself, round either way, and leaves it there', () => {
  const prefs = { ...DEFAULT_PREFERENCES, lightOffset: 0.75, lightDrift: 0.5 };
  const on = driftLight(prefs, 1);
  near(on.lightOffset, 0.25);
  near(driftLight({ ...prefs, lightDrift: -1 }, 1.5).lightOffset, 0.25);
  const off = { ...on, lightDrift: 0 };
  assert.equal(driftLight(off, 5), off);
});

test('what the user has hold of waits', () => {
  const prefs = { ...DEFAULT_PREFERENCES, lightDrift: 1, lightSun: 1, lightSunOrbit: 1 };
  const next = driftLight(prefs, 0.5, 'lightOffset');
  assert.equal(next.lightOffset, prefs.lightOffset);
  near(next.lightSunAngle, prefs.lightSunAngle + 3);
});

test('a light that is off does not orbit, and nothing leaves its slider', () => {
  const prefs = { ...DEFAULT_PREFERENCES, lightBarOrbit: 10 };
  assert.equal(driftLight(prefs, 1), prefs);
  for (const { moves, turn } of DRIFTS) assert.equal(settingFor(PREFS, moves)!.hi, turn);
});
