/**
 * The gamepad's on/off switch, and the promise its default makes.
 *
 * WHY THIS TEST EXISTS. The preference's whole value is a NEGATIVE claim --
 * that a session which never ticks the box allocates nothing -- and a negative
 * claim is exactly what no amount of using the app can confirm. Every way of
 * breaking it is silent:
 *
 *   - Reverting the holder to an eager construction, or adding a `new
 *     GamepadMenu` beside it "just to have it ready", puts a node back in
 *     `document.body` and three listeners back on `window`. Nothing throws, and
 *     the pad still works, so the only symptom is the cost returning.
 *   - A static `import` of either module instead of the dynamic one undoes the
 *     code splitting while leaving every behaviour identical. The chunk count
 *     in a build log is the only evidence.
 *   - A default of `true` in `DEFAULT_PREFERENCES` hands pad control to
 *     everyone, which is invisible to anyone testing with no pad connected --
 *     and that is most people, most of the time.
 *
 * **THE DOM-FREE ASSERTION IS THE LOAD-BEARING ONE, and it works precisely
 * BECAUSE `node --test` has no DOM.** These tests run with no `document` and no
 * `window` at all, so constructing the holder and driving it through every
 * inert path would THROW if any of it reached for either. That makes "allocates
 * nothing" a mechanically checked property rather than a comment -- there is no
 * stub here to be loosened, and no spy that could be satisfied by a different
 * allocation.
 *
 * What is deliberately NOT tested: the enabled path. Building it needs the two
 * real modules, which need a DOM, and a stub standing in for them would assert
 * the stub. The binding's and the menu's own decisions are covered by
 * `gamepadMap.test.ts`, which is pure for this reason.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { GamepadSupport } from './gamepadSupport.ts';
import { DEFAULT_PREFERENCES, PREFERENCE_KINDS } from '../prefs/preferences.ts';
import { ADVANCED, BOOL, PREFS, SETTINGS } from './settingsSpec.ts';
import { WORLD_PREFERENCE_KEYS } from '../worlds/worldFormat.ts';
import type { Command, Status } from '../orchestrator/commands.ts';

/**
 * Let an in-flight `import()` and everything after it run to completion.
 *
 * A macrotask rather than a bare `await`: the load chains several microtasks
 * (two imports through a `Promise.all`, then the build), and one tick of the
 * microtask queue would land in the middle of them. `setTimeout(0)` drains the
 * whole queue first, which is what makes the assertions after it final.
 */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * A holder wired to callbacks that record rather than act.
 *
 * The callbacks are the interesting half: an inert holder must not CALL them
 * either, because `camera()` and `status()` reach into a live orchestrator and
 * the point is that nothing is asked of the app until the pad is on.
 */
function harness(): {
  readonly support: GamepadSupport;
  readonly commands: Command[];
  readonly reads: string[];
} {
  const commands: Command[] = [];
  const reads: string[] = [];
  const support = new GamepadSupport({
    dispatch: (command) => {
      commands.push(command);
    },
    camera: () => {
      reads.push('camera');
      throw new Error('camera() reached while the pad is off');
    },
    canvasSize: () => {
      reads.push('canvasSize');
      throw new Error('canvasSize() reached while the pad is off');
    },
    status: () => {
      reads.push('status');
      return null;
    },
  });
  return { support, commands, reads };
}

// --- 1. the default -------------------------------------------------------

test('the gamepad is off for a new visitor', () => {
  // THE WHOLE FEATURE'S PREMISE. A pad rebinds reset, pause and Mutation Scale,
  // so a controller connected for another window must not reach this app until
  // its owner says so. See `Preferences.gamepadEnabled`.
  assert.equal(DEFAULT_PREFERENCES.gamepadEnabled, false);
});

test('the preference is a bool, so a hand-edited localStorage cannot smuggle a truthy string in', () => {
  // `coerce` rejects a non-boolean for a 'bool' field outright, which is what
  // keeps `"false"` -- truthy as a string -- from enabling the pad.
  assert.equal(PREFERENCE_KINDS.gamepadEnabled, 'bool');
});

// --- 2. nothing is allocated while it is off ------------------------------

test('constructing the holder touches neither the DOM nor the app', () => {
  // There is no `document` and no `window` in this environment, so a holder
  // that built the menu eagerly would throw right here -- see the header.
  const { support, commands, reads } = harness();

  assert.equal(support.isActive, false);
  assert.deepEqual(commands, []);
  assert.deepEqual(reads, []);
});

test('an off holder can be pumped and refreshed all day without waking up', () => {
  // The frame loop calls both of these unconditionally, sixty times a second,
  // for every user who never ticks the box. Each must be a null check.
  const { support, commands, reads } = harness();

  for (let i = 0; i < 120; i += 1) {
    support.pump(1 / 60);
    support.refresh({} as Status);
  }

  assert.equal(support.isActive, false);
  // Not one command, and -- the stronger half -- not one READ: the callbacks
  // that reach into the orchestrator were never called, so an off pad costs the
  // app nothing beyond two field compares.
  assert.deepEqual(commands, []);
  assert.deepEqual(reads, []);
});

test('turning it off when it was never on builds nothing to tear down', () => {
  // `setEnabled(false)` on a fresh holder is the common case: the frame loop
  // passes the preference every frame, and for most sessions it is false
  // forever. The guard must make that free rather than a repeated teardown.
  const { support, reads } = harness();

  support.setEnabled(false);
  support.setEnabled(false);
  support.pump(1 / 60);

  assert.equal(support.isActive, false);
  assert.deepEqual(reads, []);
});

test('disposing an untouched holder is harmless', () => {
  // A page teardown runs this whether the pad was ever on or not.
  const { support } = harness();

  support.dispose();
  support.dispose();
  support.pump(1 / 60);

  assert.equal(support.isActive, false);
});

// --- 3. the enable is asynchronous, and does not land synchronously -------

test('ticking the box does not build the pad on the calling frame', async () => {
  // **THE DYNAMIC IMPORT IS WHAT THIS ASSERTS**, indirectly but soundly: a
  // static import would let `setEnabled(true)` construct the menu inside the
  // call, and in a DOM-free environment that construction would THROW out of
  // `setEnabled` rather than returning. Reaching the next line at all proves the
  // modules are fetched behind a promise.
  const { support } = harness();

  support.setEnabled(true);

  // Synchronously after the tick: still nothing built.
  assert.equal(support.isActive, false);
  // And still safe to drive, because the frame loop does not stop for the load.
  support.pump(1 / 60);
  support.refresh({} as Status);

  // **THEN LET THE LOAD SETTLE, AND ASSERT IT FAILED SAFELY.** The import
  // SUCCEEDS here -- these are local modules, so there is no network to fail --
  // and the throw comes one step later, out of `new GamepadMenu` reaching for
  // `document.body`. That is the second half of `build`'s guard: a construction
  // that dies leaves the holder off and reports itself, rather than taking the
  // editor down or orphaning a node. Awaiting is also what keeps this test from
  // leaking the rejection into whichever test ran next.
  await settle();
  assert.equal(support.isActive, false);
  // And it did not latch: because `build` cleared `enabled` on the way out, the
  // user can tick the box again rather than having to reload.
  support.setEnabled(false);
  support.setEnabled(true);
  await settle();
  assert.equal(support.isActive, false);
});

test('ticking and unticking before the load lands leaves nothing installed', async () => {
  // ONE DOUBLE-CLICK ON THE CHECKBOX. Without the generation counter the
  // resolving import would append a menu to `document.body` and install three
  // window listeners that nothing would ever remove -- the switch would read
  // OFF while the pad was fully live. See `GamepadSupport.setEnabled`.
  //
  // **AND THE GENERATION CHECK IS WHAT THIS TEST ACTUALLY PROVES, because it
  // sits BEFORE the first allocation.** `new GamepadMenu` would throw in this
  // DOM-free environment, so a holder that built first and checked afterwards
  // would reach the `catch` and still report `isActive === false` -- passing
  // for the wrong reason. The evidence that it returned early instead is the
  // absence of a warning, and more usefully the `reads` log: an abandoned load
  // asks the app for nothing.
  const { support, commands, reads } = harness();

  support.setEnabled(true);
  support.setEnabled(false);

  assert.equal(support.isActive, false);

  await settle();

  assert.equal(support.isActive, false);
  assert.deepEqual(commands, []);
  assert.deepEqual(reads, []);
  support.pump(1 / 60);
});

// --- 4. the preference is wired where it belongs, and nowhere else --------

test('the checkbox exists in the panel, in Behavior, behind Advanced', () => {
  // The row is the only way to reach the feature, so its absence would make the
  // whole subsystem unreachable -- and there is no symptom for that beyond a
  // pad that never works.
  const entry = SETTINGS.find((s) => s.field === 'gamepadEnabled');
  assert.ok(entry !== undefined, 'gamepadEnabled has no registry entry');
  assert.equal(entry.group, 'Behavior');
  assert.equal(entry.panel, true);
  // A PREFERENCE, not config: loading someone's project must not rebind the
  // reader's input devices. That is the `source` split the registry draws.
  assert.equal(entry.source, PREFS);
  assert.equal(entry.kind, BOOL);
  // ADVANCED: inert for anyone with no controller, so it does not belong in the
  // tier a first-run user is shown. Same call as `showPhysicsSlider`.
  assert.equal(entry.tier, ADVANCED);
});

test('a downloaded world cannot turn a stranger’s gamepad on', () => {
  // It describes the reader's DESK, not the world -- so it is absent from the
  // allowlist, and a world that names it anyway is ignored. `worldFormat.ts`
  // records the reasoning beside the other reader-describing exclusions.
  assert.ok(!(WORLD_PREFERENCE_KEYS as readonly string[]).includes('gamepadEnabled'));
});
