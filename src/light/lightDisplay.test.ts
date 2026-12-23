import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_PREFERENCES, STORAGE_KEY, loadPreferences } from '../prefs/preferences.ts';
import { displayFor } from './lightDisplay.ts';

const PREFS = {
  ...DEFAULT_PREFERENCES,
  brightness: 1.1,
  tonemapSoftness: 1.2,
  bloomEnabled: true,
  lightBrightness: 3.1,
  lightTonemapSoftness: 3.2,
};

test('each renderer has its own brightness, tonemap and bloom', () => {
  assert.equal(displayFor(PREFS, 'particles'), PREFS);
  assert.equal(displayFor(PREFS, 'trail'), PREFS);
  const lit = displayFor(PREFS, 'light');
  assert.equal(lit.brightness, 3.1);
  assert.equal(lit.tonemapSoftness, 3.2);
  assert.equal(lit.bloomEnabled, false, 'off by default, whatever the other one is');
  assert.equal(lit.fieldOpacity, PREFS.fieldOpacity);
  assert.equal(displayFor({ ...PREFS, lightBloom: 0.3 }, 'light').bloomIntensity, 0.3);
});

test('preferences from before the split start light view at the shared brightness', () => {
  const load = (stored: object) =>
    loadPreferences({
      getItem: (k) => (k === STORAGE_KEY ? JSON.stringify(stored) : null),
      setItem: () => {},
    });
  const old = load({ brightness: 1.5, tonemapSoftness: 4, bloomEnabled: true });
  assert.deepEqual([old.lightBrightness, old.lightTonemapSoftness, old.lightBloom], [1.5, 4, 0]);
  assert.equal(load({ brightness: 1.5, lightBrightness: 0.7 }).lightBrightness, 0.7);
});
