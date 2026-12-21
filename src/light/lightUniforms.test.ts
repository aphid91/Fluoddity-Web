import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_PREFERENCES } from '../prefs/preferences.ts';
import { LIGHT_FIELDS } from './lightPresets.ts';
import {
  LIGHT_UNIFORM_SIZE,
  type LightUniformInputs,
  glowingFraction,
  hazeDensity,
  lightSettingsDiffer,
  lightSettingsFrom,
  packLightUniforms,
} from './lightUniforms.ts';

const INPUTS: LightUniformInputs = {
  view: { canvasSize: [1600, 900], windowSize: [800, 600], pan: [0.25, -0.5], zoom: 3 },
  grid: { width: 512, height: 256 },
  entityCount: 300000,
  colorMode: 1,
  highlightedCohort: 7,
  swatches: [
    { hue: 0.1, saturation: 0.2, colorSensitivity: 0.3, colorOffset: 0.4 },
    { hue: 0.5, saturation: 0.6, colorSensitivity: 0.7, colorOffset: 0.8 },
  ],
  settings: lightSettingsFrom(DEFAULT_PREFERENCES),
};
const close = (a: number | undefined, b: number): void =>
  assert.ok(a !== undefined && Math.abs(a - b) < 1e-5 * Math.max(1, Math.abs(b)), `${a} vs ${b}`);

test('every lane lands where the struct says', () => {
  const buffer = packLightUniforms(INPUTS);
  assert.equal(buffer.byteLength, LIGHT_UNIFORM_SIZE);
  const f32 = new Float32Array(buffer);
  const i32 = new Int32Array(buffer);
  assert.deepEqual([...f32.slice(0, 7)], [1600, 900, 800, 600, 0.25, -0.5, 3]);
  assert.deepEqual([...i32.slice(8, 12)], [512, 256, 300000, 1]);
  assert.equal(f32[15], 7);
  [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8].forEach((v, i) => close(f32[28 + i], v));
  const s = { ...INPUTS.settings, tint: 0.1, tintHue: 0.2, lamps: 1, air: 0.4, tintSaturation: 0.5, moonlight: 0.6 };
  const styled = new Float32Array(packLightUniforms({ ...INPUTS, settings: s }));
  [0.1, 0.2, 1, 0.4, 0.5, 0.6].forEach((v, i) => close(styled[20 + i], v));
});

test('hue drag is per world distance, so a stretched pixel turns more along its length', () => {
  const f32 = new Float32Array(packLightUniforms(INPUTS));
  const pixelAspect = 1600 / 900 / (512 / 256);
  close(f32[16]! / f32[17]!, pixelAspect);
});

test('hue drag of zero turns nothing, and its sign is the direction', () => {
  const drag = (hueDrag: number): number =>
    new Float32Array(
      packLightUniforms({ ...INPUTS, settings: { ...INPUTS.settings, hueDrag } }),
    )[16]!;
  assert.equal(drag(0), 0);
  close(drag(-1), -drag(1));
});

test('haze never reaches zero, or light in a Wrap world would never stop', () => {
  assert.ok(hazeDensity(0) > 0.1);
  assert.ok(hazeDensity(1) > hazeDensity(0.5));
});

test('glow runs from no lamps to all of them', () => {
  assert.equal(glowingFraction(0), 0);
  assert.equal(glowingFraction(1), 1);
});

test('only a light setting counts as a light change', () => {
  const p = DEFAULT_PREFERENCES;
  assert.equal(lightSettingsDiffer(p, { ...p, brightness: 1 }), false);
  for (const key of LIGHT_FIELDS) {
    assert.equal(lightSettingsDiffer(p, { ...p, [key]: p[key] + 1 }), true, key);
  }
});
