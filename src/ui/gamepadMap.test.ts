/**
 * The gamepad's decisions: deadzones, the grid cycle, and the button edges.
 *
 * WHY THIS TEST EXISTS. Every failure this file guards against is SILENT on a
 * machine with no controller plugged in, and most are silent even with one --
 * they present as "the pad feels wrong" rather than as an error.
 *
 *   - A deadzone applied per-axis instead of radially leaves a cross-shaped
 *     dead region, so diagonals refuse to move. Nothing throws.
 *   - A deadzone that does not RESCALE makes motion begin at a quarter speed
 *     the instant the stick leaves the dead region -- a jump, not a ramp.
 *   - `%` on a negative index walks off the front of the cycle array rather
 *     than wrapping, which `GRID_CYCLE[-1]` reports as `undefined` and a
 *     `setPopulationLayout` then carries into the project.
 *   - An edge detector that reports HELD state instead of transitions fires
 *     `reset` sixty times a second for one thumb press.
 *
 * The whole file is pure, so none of it needs a DOM or a pad -- which is the
 * reason the decisions live in `gamepadMap.ts` rather than in the binding.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BUTTON_THRESHOLD,
  ButtonEdges,
  GRID_CYCLE,
  STICK_DEADZONE,
  applyStickDeadzone,
  applyTriggerDeadzone,
  cycleGrid,
  pressedButtons,
} from './gamepadMap.ts';

// --- 1. the stick deadzone ------------------------------------------------

test('a resting stick reports exactly zero', () => {
  // THE BINDING'S WHOLE REASON FOR A LARGE DEADZONE: pan is a RATE, so any
  // leak here pans the camera forever with no visible cause.
  assert.deepEqual(applyStickDeadzone(0, 0), [0, 0]);
  assert.deepEqual(applyStickDeadzone(0.1, -0.1), [0, 0]);
});

test('the deadzone is radial, so a small diagonal still moves', () => {
  // 0.2 on each axis is magnitude 0.283, past a 0.25 deadzone. A PER-AXIS test
  // would zero both components and refuse a deliberate diagonal -- the
  // cross-shaped dead region named in the file header.
  const [x, y] = applyStickDeadzone(0.2, 0.2);
  assert.ok(x > 0, 'x should move');
  assert.ok(y > 0, 'y should move');
});

test('output ramps from zero at the threshold rather than jumping', () => {
  // Just past the deadzone must be nearly zero, not nearly `STICK_DEADZONE`.
  const [, justPast] = applyStickDeadzone(0, STICK_DEADZONE + 0.001);
  assert.ok(Math.abs(justPast) < 0.01, `expected a near-zero ramp, got ${String(justPast)}`);
});

test('full deflection is exactly 1, and past it is clamped', () => {
  const [, full] = applyStickDeadzone(0, 1);
  assert.equal(Math.abs(full), 1);
  // Some drivers report slightly past full; an unclamped value would pan
  // faster than the tuning constant says it can.
  const [, over] = applyStickDeadzone(0, 1.4);
  assert.equal(Math.abs(over), 1);
});

test('direction survives the rescale', () => {
  // The sign of each axis is what decides which way the camera goes, so a
  // rescale that lost it would invert the pan rather than slow it.
  const [x, y] = applyStickDeadzone(-0.8, 0.8);
  assert.ok(x < 0 && y > 0);
});

// --- 2. the trigger deadzone ----------------------------------------------

test('a rested trigger does not zoom, and a full squeeze is 1', () => {
  assert.equal(applyTriggerDeadzone(0), 0);
  assert.equal(applyTriggerDeadzone(0.1), 0);
  assert.equal(applyTriggerDeadzone(1), 1);
});

test('a digital trigger still reaches full speed', () => {
  // Some drivers report a Switch trigger as 0 or 1 with nothing between. The
  // threshold has to pass that through rather than treating 1 as noise.
  assert.equal(applyTriggerDeadzone(1), 1);
});

// --- 3. the grid cycle ----------------------------------------------------

test('the cycle advances and wraps forward', () => {
  assert.equal(cycleGrid(1, 1), 4);
  assert.equal(cycleGrid(4, 1), 16);
  // Wraps rather than stopping, as asked.
  assert.equal(cycleGrid(16, 1), 1);
});

test('the cycle wraps BACKWARD without indexing off the array', () => {
  // THE BUG THE `+ size` GUARD PREVENTS. A bare `%` gives -1 here, and
  // `GRID_CYCLE[-1]` is `undefined` -- which would travel into a
  // `setPopulationLayout` as a cohort count.
  assert.equal(cycleGrid(1, -1), 16);
  assert.equal(cycleGrid(16, -1), 4);
});

test('an off-cycle state enters at the first entry from either bumper', () => {
  // Asked for directly: "just start on 1 if it was in a non-enumerated state".
  // 64 cohorts is on no grid button; `null` is "not a grid layout at all",
  // which is a different question with the same answer.
  assert.equal(cycleGrid(64, 1), GRID_CYCLE[0]);
  assert.equal(cycleGrid(64, -1), GRID_CYCLE[0]);
  assert.equal(cycleGrid(null, 1), GRID_CYCLE[0]);
  assert.equal(cycleGrid(null, -1), GRID_CYCLE[0]);
});

test('every result is a member of the cycle', () => {
  // Totality, so a caller can dispatch the result without checking it.
  for (const current of [null, 0, 1, 4, 16, 64, -5, 1.5]) {
    for (const delta of [1, -1]) {
      assert.ok(
        GRID_CYCLE.includes(cycleGrid(current, delta)),
        `cycleGrid(${String(current)}, ${String(delta)}) left the cycle`,
      );
    }
  }
});

// --- 4. the button edges --------------------------------------------------

/** A button list at the given indices, for `pressedButtons`. */
function pad(pressed: readonly number[], length = 16): { readonly value: number }[] {
  return Array.from({ length }, (_, i) => ({ value: pressed.includes(i) ? 1 : 0 }));
}

test('a held button edges exactly once', () => {
  // THE FAILURE THIS CLASS EXISTS FOR: without it, one thumb press on `reset`
  // would fire sixty times a second.
  const edges = new ButtonEdges();
  assert.deepEqual([...edges.pressedSince([0])], [0]);
  assert.deepEqual([...edges.pressedSince([0])], []);
  assert.deepEqual([...edges.pressedSince([0])], []);
});

test('releasing and pressing again edges again', () => {
  const edges = new ButtonEdges();
  edges.pressedSince([0]);
  edges.pressedSince([]);
  assert.deepEqual([...edges.pressedSince([0])], [0]);
});

test('several buttons edge independently in one poll', () => {
  const edges = new ButtonEdges();
  edges.pressedSince([0]);
  // 0 is already held, so only 3 is new.
  assert.deepEqual([...edges.pressedSince([0, 3])], [3]);
});

test('adopt swallows what is already held', () => {
  // A pad connected with a button down, or a window regaining focus mid-press,
  // must not report a press the user did not perform during this session.
  const edges = new ButtonEdges();
  edges.adopt([1]);
  assert.deepEqual([...edges.pressedSince([1])], []);
});

test('reset makes the next poll report, not adopt', () => {
  // `reset` is what connect/disconnect/blur call. The next poll is a fresh
  // read, so a button held across it IS a press as far as this session knows
  // -- the alternative is a dropped first press after every tab switch.
  const edges = new ButtonEdges();
  edges.pressedSince([2]);
  edges.reset();
  assert.deepEqual([...edges.pressedSince([2])], [2]);
});

// --- 5. the pressed-button threshold --------------------------------------

test('pressedButtons reads value against the threshold, not the pressed flag', () => {
  assert.deepEqual([...pressedButtons(pad([0, 5]))], [0, 5]);
  assert.deepEqual([...pressedButtons(pad([]))], []);
});

test('a lightly-rested trigger is not a press', () => {
  // Some drivers set `pressed: true` at the faintest touch, which would make
  // the triggers' own deadzone a lie anywhere a binding tested the flag.
  const light = [{ value: BUTTON_THRESHOLD - 0.1 }];
  assert.deepEqual([...pressedButtons(light)], []);
});

test('a short button array does not report phantom presses', () => {
  // Pads report different button counts; indexing past the end must be absent
  // rather than `undefined` treated as pressed.
  assert.deepEqual([...pressedButtons(pad([], 4))], []);
});
