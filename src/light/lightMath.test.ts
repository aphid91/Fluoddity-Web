/**
 * The solver's weights and sizes. What the shader does with them needs a GPU;
 * what these pin is the part that would go wrong quietly -- a light field a few
 * percent too bright, or brighter along one axis.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DROPDOWN_MODES } from '../ui/settingsSpec.ts';
import {
  LIGHT_RESOLUTIONS,
  autoResolution,
  coneOffset,
  coneTable,
  gridFor,
  joinWeight,
  rayCount,
  resolutionFor,
  stepLengths,
  autoAlternates,
  jitters,
} from './lightMath.ts';

const near = (actual: number, expected: number, tolerance: number, what: string): void =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} vs ${expected}`);

test('the grid is a power of two on both sides, with nearly square pixels', () => {
  assert.deepEqual(gridFor(512, 1), { width: 512, height: 512 });
  for (const aspect of [0.25, 0.6, 1, 1.3, 16 / 9, 2.35, 4]) {
    const { width, height } = gridFor(512, aspect);
    assert.equal(Math.log2(width) % 1, 0);
    assert.equal(Math.log2(height) % 1, 0);
    const stretch = Math.abs(Math.log2(aspect / (width / height)));
    assert.ok(stretch <= 1.0001, `aspect ${aspect} stretches pixels by 2^${stretch}`);
  }
});

test('an unusable aspect gives a square grid, not NaN', () => {
  for (const aspect of [0, -1, NaN, Infinity]) {
    assert.deepEqual(gridFor(256, aspect), { width: 256, height: 256 });
  }
});

test('every quality choice has a resolution, and every resolution a choice', () => {
  assert.equal(LIGHT_RESOLUTIONS.length, DROPDOWN_MODES.lightQuality.length);
  DROPDOWN_MODES.lightQuality.forEach((label, i) => {
    const resolution = resolutionFor(i);
    if (i === 0) assert.equal(resolution, null);
    else assert.ok(label.includes(`(${resolution})`), `${label} is ${resolution}`);
  });
  assert.equal(resolutionFor(99), null, 'a value from a newer version means Auto');
});

test('Auto never picks more than a slow machine can do', () => {
  assert.equal(autoResolution(0.8), 512);
  assert.equal(autoResolution(3), 256);
  assert.equal(autoResolution(15), 128);
  assert.equal(autoResolution(Infinity), 128);
});

test('the largest grid stays inside the default storage binding limit', () => {
  // 20 bytes: an arriving ray with static lights on, the widest thing stored.
  for (const aspect of [0.25, 1, 4]) {
    const { width, height } = gridFor(1024, aspect);
    const rays = Math.max(rayCount(width, height, 1), rayCount(height, width, 1));
    assert.ok(rays * 20 <= 128 * 2 ** 20, `aspect ${aspect}: ${rays * 20} bytes`);
  }
});

test('step lengths are close to the true length at every slope', () => {
  for (const q of [0.7, 1, 1.4]) {
    const [flat, steep] = stepLengths(q);
    for (let s = 0; s <= 1; s += 0.05) {
      const drawn = (1 - s) * flat + s * steep;
      near(drawn / Math.hypot(1, q * s), 1, q > 1.2 ? 0.1 : 0.06, `q ${q} slope ${s}`);
    }
  }
});

test('the pairs that make a ray add up to one ray', () => {
  for (const length of [2, 4, 8]) {
    for (let rise = -length; rise <= length; rise++) {
      const total = [-1, 0, 1].reduce((sum, bend) => {
        const w = joinWeight(length, rise, bend);
        // Neither half may rise more than one row per column.
        if (w > 0 && Math.abs(rise) < length) {
          assert.ok(Math.abs((rise - bend) / 2) <= length / 2);
        }
        return sum + w;
      }, 0);
      assert.equal(total, 1, `length ${length} rise ${rise}`);
    }
  }
});

test('the two passes together see the whole circle, at every length', () => {
  // Each ray's weight is its angle over its step length, so weight times length
  // is angle; two directions along each line, and two passes.
  for (const q of [0.75, 1, 1.4]) {
    for (const length of [1, 4, 64]) {
      let angle = 0;
      for (const ratio of [q, 1 / q]) {
        const cones = coneTable(64, ratio);
        const [flat, steep] = stepLengths(ratio);
        for (let rise = -length; rise <= length; rise++) {
          const s = Math.abs(rise) / length;
          angle += 2 * cones[coneOffset(length) + rise + length]!
            * ((1 - s) * flat + s * steep);
        }
      }
      near(angle, 2 * Math.PI, 0.01, `q ${q} length ${length}`);
    }
  }
});

test('the cone table is exactly as long as its offsets say, and symmetric', () => {
  const cones = coneTable(32, 1.2);
  assert.equal(cones.length, coneOffset(32) + 65);
  for (let length = 1; length <= 32; length *= 2) {
    for (let rise = 1; rise <= length; rise++) {
      const at = coneOffset(length) + length;
      near(cones[at + rise]!, cones[at - rise]!, 1e-6, `length ${length} rise ${rise}`);
    }
  }
});

test('jitter covers the pixel evenly and leaves the light where it was', () => {
  assert.deepEqual(jitters(1), [[0, 0]]);
  for (const count of [2, 7, 16, 64, 240]) {
    const places = jitters(count);
    for (const k of [0, 1] as const) {
      const sorted = places.map((p) => p[k]).sort((a, b) => a - b);
      assert.ok(Math.abs(sorted.reduce((a, b) => a + b, 0)) < 1e-9, String(count));
      assert.ok(sorted.at(-1)! < 1 && sorted[0]! > -1, 'no further than a pixel');
      const gap = Math.max(...sorted.slice(1).map((v, i) => v - sorted[i]!));
      if (count > 2) assert.ok(gap < 4 / count, `${count}: a gap of ${gap}`);
    }
  }
});

test('Auto halves only a solve that takes much of a frame', () => {
  const at = (side: number) => ({ width: side, height: side });
  // An integrated GPU at the 128 it is given, and a good one at 512 and at 1024.
  assert.equal(autoAlternates(17, at(128)), true);
  assert.equal(autoAlternates(0.8, at(512)), false);
  assert.equal(autoAlternates(0.8, at(1024)), true);
});
