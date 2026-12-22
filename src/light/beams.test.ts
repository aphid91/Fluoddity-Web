/** Where the static lights are, and that the rays from them cover the world. */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_PREFERENCES } from '../prefs/preferences.ts';
import { MAX_BEAMS, type StaticLight, beamsOf } from './beams.ts';
import { colorOfHue, rgbOf } from './lightColor.ts';

const HALF = [1.25, 0.8] as const;
const GRID = { width: 256, height: 128 };
const LIGHT: StaticLight = { brightness: 1, color: 0xff8000, distance: 2, turn: 0, length: 0 };
const beams = (changes: Partial<StaticLight>) => beamsOf({ ...LIGHT, ...changes }, HALF, GRID);
const near = (a: number, b: number, what = ''): void =>
  assert.ok(Math.abs(a - b) < 1e-6, `${what} ${a} vs ${b}`);

test('a light that is off is no beams at all', () => {
  assert.deepEqual(beams({ brightness: 0 }), []);
  assert.deepEqual(beams({ brightness: NaN }), []);
  assert.equal(DEFAULT_PREFERENCES.lightBar, 0);
  assert.equal(DEFAULT_PREFERENCES.lightSun, 0);
  assert.equal(DEFAULT_PREFERENCES.lightBounce, 0);
  assert.equal(DEFAULT_PREFERENCES.lightStaticDrag, 0);
});

test('distance 1 is the edge of the world on every side, anticlockwise from the right', () => {
  const at = (turn: number) => beams({ distance: 1, turn })[0]!.origin;
  for (const [turn, x, y] of [[0, 1.25, 0], [0.25, 0, 0.8], [0.5, -1.25, 0], [0.75, 0, -0.8]] as const) {
    near(at(turn)[0], x);
    near(at(turn)[1], y);
  }
});

test('a bar faces the middle of the world', () => {
  const bar = beams({ distance: 1.1, turn: 0.25, length: 2 });
  assert.equal(bar.length, MAX_BEAMS);
  for (const b of bar) near(b.origin[1], 0.88);
  assert.ok(bar[0]!.origin[0] > 0.9 && bar.at(-1)!.origin[0] < -0.9);
});

test('a small light far away takes few points, and a point takes one', () => {
  assert.equal(beams({ length: 0 }).length, 1);
  assert.ok(beams({ distance: 6, length: 0.05 }).length <= 4);
});

test('distance changes the shadows and not the exposure', () => {
  for (const distance of [1, 2, 6]) {
    const total = beams({ distance, length: 0.5 })
      .reduce((sum, b) => sum + b.power / Math.hypot(...b.origin), 0);
    assert.ok(Math.abs(total - 1) < 0.05, `${distance}: ${total}`);
  }
});

test('every point of the world is within the fan and its reach', () => {
  for (const distance of [0, 0.5, 0.99, 1, 1.01, 1.5, 6]) {
    for (let turn = 0; turn < 1; turn += 0.07) {
      for (const b of beams({ distance, turn, length: 1.5 })) {
        for (let x = -1; x <= 1; x += 0.25) {
          for (let y = -1; y <= 1; y += 0.25) {
            const [dx, dy] = [x * HALF[0] - b.origin[0], y * HALF[1] - b.origin[1]];
            const r = Math.hypot(dx, dy);
            assert.ok(r >= b.near - 1e-9 && r <= b.far + 1e-9);
            if (r < 1e-9) continue;
            const off = Math.atan2(dy, dx) - b.facing;
            const round = Math.abs(Math.atan2(Math.sin(off), Math.cos(off)));
            assert.ok(round <= b.spread + 1e-9, `${distance} ${turn}: ${round} > ${b.spread}`);
          }
        }
      }
    }
  }
});

test('a colour survives being one number', () => {
  assert.deepEqual(rgbOf(0xff0080), [1, 0, 128 / 255]);
  assert.equal(colorOfHue(0, 1), 0xff0000);
  assert.equal(colorOfHue(1 / 3, 1), 0x00ff00);
  assert.equal(colorOfHue(0.7, 0), 0xffffff);
});
