import { DRIFTS } from './lightDrift.ts';
import { LIGHT_DISPLAY_FIELDS } from './lightDisplay.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_PREFERENCES } from '../prefs/preferences.ts';
import { LIGHT_FIELDS } from './lightPresets.ts';
import {
  LIGHT_SHIFT_OFFSET,
  LIGHT_UNIFORM_SIZE,
  type LightUniformInputs,
  hazeDensity,
  lightSettingsDiffer,
  lightSettingsFrom,
  packLightUniforms,
  trailUniforms,
  perSolve,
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
  running: true,
  cohorts: 64,
  configs: 3,
  solves: 1,
  shift: [0.25, -0.25, 0.125, 0] as const,
  comesRound: true,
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
  [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8].forEach((v, i) => close(f32[60 + i], v));
  assert.deepEqual([...f32.slice(LIGHT_SHIFT_OFFSET / 4, 56)], [0.25, -0.25, 0.125, 0]);
  assert.equal(f32[47], 1);
  const s = {
    ...INPUTS.settings,
    signal: 4, sensitivity: 3, signal2: 5, sensitivity2: -2,
    offset: 0.25, ratio: 0.3, softness: 0.4, unlitGlow: 0.5, headlights: -0.5,
    strength: 2, air: 0.6, hueShift: 0.5, saturation: 1.5,
    bodyColor: 0.7, tint: 0.1, tintColor: 0xff0033, wallGlow: 1.1,
    afterglow: 0.75, bounce: 0.9, hueDrag: 0,
    bar: 2, barColor: 0xff0000, sun: 0.5, sunColor: 0x00ff00,
  };
  const styled = new Float32Array(packLightUniforms({ ...INPUTS, settings: s }));
  const expected: Record<number, number[]> = {
    20: [4, 3, 5, -2], 24: [0.25, 0.3, 0.4, 0.5], 28: [2, 0.6, Math.PI, 1.5],
    16: [64, 3, 1.1], 34: [0.7], 36: [1, 0, 0.2, 0.1], 40: [0.25, 0.9], 43: [-0.35], 44: [6, 0, 0], 48: [0, 0.5, 0],
  };
  for (const [at, values] of Object.entries(expected)) {
    values.forEach((v, i) => close(styled[Number(at) + i], v));
  }
});

test('hue drag is per world distance, so a stretched pixel turns more along its length', () => {
  const { settings, grid, view } = INPUTS;
  const [x, y] = trailUniforms({ ...settings, hueDrag: 1 }, grid, view.canvasSize);
  const pixelAspect = 1600 / 900 / (512 / 256);
  close(x / y, pixelAspect);
});

test('hue drag of zero turns nothing, and its sign is the direction', () => {
  const drag = (hueDrag: number): number =>
    trailUniforms({ ...INPUTS.settings, hueDrag }, INPUTS.grid, INPUTS.view.canvasSize)[0];
  assert.equal(drag(0), 0);
  close(drag(-1), -drag(1));
});

test('haze never reaches zero, or light in a Wrap world would never stop', () => {
  assert.ok(hazeDensity(0) > 0.1);
  assert.ok(hazeDensity(1) > hazeDensity(0.5));
});

test('nothing is remembered while paused', () => {
  const rate = (running: boolean): number =>
    new Float32Array(packLightUniforms({ ...INPUTS, running }))[42]!;
  assert.ok(rate(true) > 0);
  assert.equal(rate(false), 0);
});

test('solving more often leaves the averages lasting as long', () => {
  const settings = { ...INPUTS.settings, afterglow: 0.8 };
  const lanes = (solves: number): Float32Array =>
    new Float32Array(packLightUniforms({ ...INPUTS, settings, solves }));
  for (const lane of [40, 42]) {
    const kept = 1 - lanes(1)[lane]!;
    assert.ok(kept > 0 && kept < 1);
    close((1 - lanes(60)[lane]!) ** 60, kept);
  }
  // No afterglow is none, however often: every solve starts afresh.
  assert.equal(perSolve(1, 60), 1);
});

test('a selected cohort pins moonlight', () => {
  const moonlight = (highlightedCohort: number, setting: number): number => {
    const settings = { ...INPUTS.settings, moonlight: setting };
    return new Float32Array(packLightUniforms({ ...INPUTS, highlightedCohort, settings }))[35]!;
  };
  const pinned = moonlight(-1, 0.75);
  for (const setting of [0, 0.3, 1]) {
    close(moonlight(0, setting), pinned);
    close(moonlight(-1, setting), (pinned * setting) / 0.75);
  }
});

test('only a light setting counts as a light change', () => {
  const p = DEFAULT_PREFERENCES;
  assert.equal(lightSettingsDiffer(p, { ...p, brightness: 1 }), false);
  for (const key of LIGHT_FIELDS) {
    // The tone is put on afterwards, by the assembler, which runs on held frames too.
    if (LIGHT_DISPLAY_FIELDS.has(key)) continue;
    // A rate shows nothing until it has moved something.
    if (DRIFTS.some((d) => d.rate === key)) continue;
    assert.equal(lightSettingsDiffer(p, { ...p, [key]: p[key] + 1 }), true, key);
  }
});
