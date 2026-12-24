/** The Bar's place on the rim and the Sun's direction, as the solver is given them. */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_PREFERENCES } from '../prefs/preferences.ts';
import { type EdgeLights, outsideTable } from './edgeLights.ts';
import { colorOfHue, rgbOf } from './lightColor.ts';
import { coneOffset, stepLengths } from './lightMath.ts';

const GRID = { width: 64, height: 32 };
const WORLD = [2.5, 1.6] as const;
const LIGHTS: EdgeLights = { barTurn: 0, barSpan: 0.25, sunTurn: 0, sunSpread: 0.1 };

/** The table taken apart, for axis 0: columns are x, rows are y. */
function parts(changes: Partial<EdgeLights>, axis: 0 | 1 = 0) {
  const [cols, rows] = axis === 0 ? [64, 32] : [32, 64];
  const cones = coneOffset(cols) + 2 * cols + 1;
  const table = outsideTable({ ...LIGHTS, ...changes }, GRID, WORLD, axis);
  assert.equal(table.length, 2 * cones + 2 * cols + 2 * (rows + 1));
  const at = (start: number, count: number) => [...table.slice(start, start + count)];
  const edges = 2 * cones;
  return {
    cols,
    forward: at(0, cones),
    back: at(cones, cones),
    first: at(edges, cols),
    last: at(edges + cols, cols),
    near: at(edges + 2 * cols, rows + 1),
    far: at(edges + 2 * cols + rows + 1, rows + 1),
  };
}
const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

test('every part of Light view that costs something extra is off by default', () => {
  assert.equal(DEFAULT_PREFERENCES.lightBar, 0);
  assert.equal(DEFAULT_PREFERENCES.lightSun, 0);
  assert.equal(DEFAULT_PREFERENCES.lightBounce, 0);
  assert.equal(DEFAULT_PREFERENCES.lightFilter, 0);
});

test('the Bar goes round the rim anticlockwise from the right', () => {
  for (const [turn, side] of [[0, 'far'], [0.25, 'last'], [0.5, 'near'], [0.75, 'first']] as const) {
    const p = parts({ barTurn: turn });
    for (const name of ['first', 'last', 'near', 'far'] as const) {
      assert.equal(sum(p[name]) > 5, name === side, `${turn} ${name}`);
    }
  }
});

test('an eighth of a turn is the corner, with as much of the Bar on either side of it', () => {
  const p = parts({ barTurn: 1 / 8 });
  const [onTop, onRight] = [sum(p.last) * (WORLD[0] / 64), sum(p.far) * (WORLD[1] / 32)];
  assert.ok(onTop > 0.3 && Math.abs(onTop - onRight) < 0.05, `${onTop} ${onRight}`);
  assert.equal(sum(p.first) + sum(p.near), 0);
});

test('a Bar all the way round has no ends', () => {
  const p = parts({ barSpan: 1, barTurn: 0.3 });
  for (const v of [...p.first, ...p.last, ...p.near.slice(0, -1), ...p.far.slice(0, -1)]) {
    assert.equal(v, 1);
  }
});

test('both axes see the same Bar', () => {
  const [x, y] = [parts({ barTurn: 0.1 }), parts({ barTurn: 0.1 }, 1)];
  assert.deepEqual(x.last, y.far.slice(0, -1));
  assert.deepEqual(x.far.slice(0, -1), y.last);
});

test('the Sun gives as much light whichever way it shines and however soft it is', () => {
  for (const sunSpread of [0, 0.1, 1]) {
    for (let sunTurn = 0; sunTurn < 1; sunTurn += 0.0831) {
      let light = 0;
      for (const axis of [0, 1] as const) {
        const { cols, forward, back } = parts({ sunTurn, sunSpread }, axis);
        const ratio = axis === 0 ? WORLD[1] / 32 / (WORLD[0] / 64) : WORLD[0] / 64 / (WORLD[1] / 32);
        const [flat, steep] = stepLengths(ratio);
        for (let rise = -cols; rise <= cols; rise++) {
          const s = Math.abs(rise) / cols;
          const i = coneOffset(cols) + rise + cols;
          light += (forward[i]! + back[i]!) * ((1 - s) * flat + s * steep);
        }
      }
      assert.ok(Math.abs(light / (2 * Math.PI) - 1) < 0.02, `${sunTurn} ${sunSpread}: ${light}`);
    }
  }
});

test('light from the Sun travels away from it', () => {
  const p = parts({ sunTurn: 0 });
  assert.equal(sum(p.forward), 0);
  assert.ok(sum(p.back) > 0);
  assert.ok(sum(parts({ sunTurn: 0.5 }).forward) > 0);
  // Up and to the right of the world, so the rays going left lean down.
  const { back, cols } = parts({ sunTurn: 0.05 });
  const longest = back.slice(coneOffset(cols));
  assert.ok(sum(longest.slice(cols)) > 10 * sum(longest.slice(0, cols)));
});

test('a colour survives being one number', () => {
  assert.deepEqual(rgbOf(0xff0080), [1, 0, 128 / 255]);
  assert.equal(colorOfHue(0, 1), 0xff0000);
  assert.equal(colorOfHue(1 / 3, 1), 0x00ff00);
  assert.equal(colorOfHue(0.7, 0), 0xffffff);
});
