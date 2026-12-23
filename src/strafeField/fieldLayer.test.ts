import { test } from 'node:test';
import assert from 'node:assert/strict';

import { layersPresent } from './fieldLayer.ts';

test('layersPresent finds paint in either half of any texel, whatever its sign', () => {
  const blank = [0, 0, 0, 0];
  assert.deepEqual(layersPresent([]), []);
  assert.deepEqual(layersPresent([...blank, ...blank]), []);
  assert.deepEqual(layersPresent([...blank, 0, -0.5, 0, 0]), ['walls']);
  assert.deepEqual(layersPresent([...blank, 0, 0, 1e-6, 0]), ['trails']);
  assert.deepEqual(layersPresent([1, 0, 0, 0, 0, 0, 0, 1]), ['walls', 'trails']);
});
