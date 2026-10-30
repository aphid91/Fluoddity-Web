/**
 * The gamepad poll: pad snapshots in, commands and camera calls out.
 *
 * `gamepadMap.ts` is the half that DECIDES -- deadzones, the grid cycle, the
 * button edges -- and this is the half that polls `navigator.getGamepads()` and
 * dispatches, holding no tuning of its own. The same split as
 * `inputTracker.ts`/`inputBinding.ts` and `touchGestures.ts`/`touchBinding.ts`.
 *
 * =============================================================================
 * INSTALLED ONLY ON THE DESKTOP LAYOUT
 * =============================================================================
 *
 * `main.ts` constructs this only when the mobile layout did NOT resolve, so on
 * touch it does not exist -- the same arrangement `bindTouch` has in reverse,
 * and for a reason beyond the obvious one that phones have no gamepads. The
 * bindings below reach for controls that the touch layout moves or drops: the
 * mutation slider changes CSS, the menu bar becomes bottom sheets, and the grid
 * buttons are laid out differently. Rather than teach every binding two
 * layouts, the whole file is desktop-only.
 *
 * **IT ADDS, IT DOES NOT MODIFY.** Nothing in `inputBinding.ts` knows this
 * exists, and no keyboard or mouse path changes. A gamepad and a keyboard can
 * be used in the same session, in the same breath -- the only shared mutable
 * state is the camera and the command bus, both of which are last-writer-wins
 * per frame and already shared by the mouse and the keys.
 *
 * =============================================================================
 * NO `preventDefault`, BECAUSE THERE IS NOTHING TO PREVENT
 * =============================================================================
 *
 * The Gamepad API delivers no events, so the browser has no default gamepad
 * behaviour to suppress and no focus model to respect. That also means the
 * focus gate `isEditableTarget` enforces for the keyboard has NO analogue here:
 * a gamepad press cannot be "typing into a field", so there is nothing to
 * defend. The one place that matters is the gamepad menu, which owns the pad's
 * discrete buttons entirely while it is open -- see `pollMenu`.
 */

import {
  AXIS_LEFT_X,
  AXIS_LEFT_Y,
  AXIS_RIGHT_Y,
  BUMPER_LEFT,
  BUMPER_RIGHT,
  ButtonEdges,
  DPAD_DOWN,
  DPAD_LEFT,
  DPAD_RIGHT,
  DPAD_UP,
  FACE_BOTTOM,
  FACE_LEFT,
  FACE_RIGHT,
  FACE_TOP,
  MUTATION_PER_SECOND,
  PAN_PER_SECOND,
  PAN_STICK_SCALE,
  SELECT,
  START,
  STICK_LEFT_CLICK,
  TRIGGER_LEFT,
  TRIGGER_RIGHT,
  ZOOM_PER_SECOND,
  ZOOM_TRIGGER_SCALE,
  applyStickDeadzone,
  applyTriggerDeadzone,
  cycleGrid,
  pressedButtons,
} from './gamepadMap.ts';
import { CONFIG, settingFor } from './settingsSpec.ts';
// The same two constants the mutation overlay imports, and from the same
// modules: `IC.GRID` to tell a grid layout from a matching count scattered at
// random, and `NO_COHORT` for the "nothing is lit" sentinel. Imported rather
// than written as literals so a renumbering cannot silently invert either test
// -- `IC.GRID` is 0, which is exactly the value a hand-written guess gets wrong.
import { IC } from '../particleSystem/config.ts';
import { NO_COHORT } from '../selection/cohortHighlight.ts';
import type { Command, Status } from '../orchestrator/commands.ts';
import type { CameraState } from '../camera/cameraState.ts';
import type { CanvasSize } from '../particleSystem/coords.ts';
import type { GamepadMenu } from './gamepadMenu.ts';

export interface GamepadBindingOptions {
  /** Where app commands go. The same bus the keyboard and the menus use. */
  readonly dispatch: (command: Command) => void;
  /** The live camera, panned and zoomed directly -- see `applyAnalog`. */
  readonly camera: () => CameraState;
  /** World dimensions, for the pan conversion. Read per poll. */
  readonly canvasSize: () => CanvasSize;
  /** Last frame's status, for the values the analog bindings need. */
  readonly status: () => Status | null;
  /** The Start-button menu. Owns the pad's buttons while it is open. */
  readonly menu: GamepadMenu;
}

/**
 * Poll a connected pad once per frame and act on it.
 *
 * Returns a `pump(dt)` to call from the frame loop, next to `touch?.pump(now)`.
 * Takes `dt` rather than a timestamp because every rate here is per-second and
 * the loop has already computed the delta -- see the `gamepadMap` header on why
 * the frame loop is the only clock.
 */
export function bindGamepad(opts: GamepadBindingOptions): {
  pump(dt: number): void;
  dispose(): void;
} {
  const edges = new ButtonEdges();
  /** The pad index being read, or null when none is connected. */
  let padIndex: number | null = null;

  /**
   * A pad arriving or leaving resets the edge history.
   *
   * Without this, unplugging a controller with a button held and plugging it
   * back in would report that button as newly pressed -- a reset or a pause the
   * user never performed. `adopt` on the next poll swallows whatever is held.
   */
  const onConnect = (event: GamepadEvent): void => {
    padIndex = event.gamepad.index;
    edges.reset();
  };
  const onDisconnect = (event: GamepadEvent): void => {
    if (padIndex === event.gamepad.index) padIndex = null;
    edges.reset();
  };

  /**
   * Leaving the window drops the edge history too.
   *
   * Browsers stop reporting gamepad state for a blurred page, so a button held
   * across a tab switch comes back looking like a fresh press on return. The
   * keyboard path guards the same transition with `onFocusLost`.
   */
  const onBlur = (): void => {
    edges.reset();
  };

  window.addEventListener('gamepadconnected', onConnect);
  window.addEventListener('gamepaddisconnected', onDisconnect);
  window.addEventListener('blur', onBlur);

  /**
   * The pad to read, or null.
   *
   * **RE-QUERIED EVERY POLL, never cached across frames.** `getGamepads()`
   * returns immutable snapshots: a stored `Gamepad` keeps the axis values it had
   * when it was fetched, so caching one would read the same stick position
   * forever. This is the single most common mistake with this API.
   *
   * Falls back to a scan when no connect event was seen -- a pad already
   * connected before the page loaded fires nothing until a button is pressed,
   * so the event alone would miss it.
   */
  const currentPad = (): Gamepad | null => {
    const pads = navigator.getGamepads();
    if (padIndex !== null) {
      const pad = pads[padIndex];
      if (pad !== null && pad !== undefined && pad.connected) return pad;
      padIndex = null;
    }
    for (const pad of pads) {
      if (pad !== null && pad !== undefined && pad.connected) {
        padIndex = pad.index;
        return pad;
      }
    }
    return null;
  };

  return {
    pump(dt: number): void {
      const pad = currentPad();
      if (pad === null) return;

      const pressed = pressedButtons(pad.buttons);

      const menuOpen = opts.menu.isOpen;

      // ===================================================================
      // THE MENU TAKES THE BUTTONS AND THE RIGHT STICK. THE REST STAYS LIVE.
      // ===================================================================
      //
      // While the menu is open its highlight owns the dpad, the bumpers and the
      // face buttons, so routing them to the simulation as well would make a
      // single dpad press both move the highlight and step the cohort.
      //
      // **THE RIGHT STICK IS NOW CLAIMED TOO**, because it scrolls the list --
      // and it must therefore NOT also drag the mutation rate, or browsing a
      // config list would quietly rewrite the most consequential value in the
      // project. `applyAnalog` takes the flag rather than being skipped, since
      // the LEFT stick and the TRIGGERS deliberately stay live: the whole point
      // of previewing under the highlight is to look at it, and being unable to
      // pan or zoom what you are auditioning would defeat the preview.
      applyAnalog(opts, pad, dt, menuOpen);

      // `pressedSince` runs EXACTLY ONCE per poll either way, and that is why
      // it is hoisted out of the branch: it MUTATES the edge history, so
      // calling it on one path and not the other -- or twice -- would desync
      // what counts as a press. Only the destination differs.
      const downs = edges.pressedSince(pressed);
      if (menuOpen) {
        // The scroll is a RATE, so it runs every frame rather than only on the
        // frames a button edged -- which is why it is a second call and not
        // part of `handle`.
        opts.menu.scroll(applyStickDeadzone(0, pad.axes[AXIS_RIGHT_Y] ?? 0)[1], dt);
        opts.menu.handle(downs);
      } else {
        applyButtons(opts, downs);
      }
    },
    dispose(): void {
      window.removeEventListener('gamepadconnected', onConnect);
      window.removeEventListener('gamepaddisconnected', onDisconnect);
      window.removeEventListener('blur', onBlur);
    },
  };
}

/**
 * The continuous bindings: left stick pans, triggers zoom, right stick drags
 * the mutation rate.
 *
 * All three are RATES scaled by `dt`, so they move at one speed on any monitor
 * -- the discipline `applyCameraKeys` keeps for WASD, and the reason these are
 * not expressed as hotkey-table rows.
 *
 * **THE CAMERA IS TOUCHED DIRECTLY, NOT THROUGH A COMMAND**, which is the same
 * choice `touchBinding.ts` makes for a pinch and for the same reason: the
 * camera is view state outside the undo timeline, and pushing sixty pan
 * commands a second through the bus would record a history entry per frame. The
 * mutation rate is the opposite case -- it IS config, so it goes through
 * `editSetting` and relies on that command's coalescing.
 */
function applyAnalog(
  opts: GamepadBindingOptions,
  pad: Gamepad,
  dt: number,
  menuOpen: boolean,
): void {
  // Guards the whole function, not each binding: a non-positive delta would
  // make every rate below a no-op anyway, and `applyCameraKeys` returns early
  // on exactly this condition.
  if (dt <= 0) return;

  const axes = pad.axes;
  const camera = opts.camera();

  // --- left stick pans -----------------------------------------------------
  const [stickX, stickY] = applyStickDeadzone(
    axes[AXIS_LEFT_X] ?? 0,
    axes[AXIS_LEFT_Y] ?? 0,
  );
  if (stickX !== 0 || stickY !== 0) {
    const step = PAN_PER_SECOND * PAN_STICK_SCALE * dt;
    // **THE Y AXIS IS NEGATED, and this is the sign error worth naming.** A
    // gamepad reports stick-UP as NEGATIVE y (the screen convention), while
    // `panByFraction` takes +y as UP in world space -- which is why
    // `applyCameraKeys` maps `KeyW` to +1. Passing the raw axis through gives a
    // camera that moves opposite the thumb on one axis only, which reads as the
    // pad being broken rather than as a sign slip.
    camera.panByFraction([stickX * step, -stickY * step], opts.canvasSize());
  }

  // --- triggers zoom -------------------------------------------------------
  //
  // Right zooms IN and left zooms OUT, as asked. Both are read and subtracted
  // rather than branched, so squeezing both at once cancels instead of letting
  // whichever was tested first win.
  const zoomIn = applyTriggerDeadzone(pad.buttons[TRIGGER_RIGHT]?.value ?? 0);
  const zoomOut = applyTriggerDeadzone(pad.buttons[TRIGGER_LEFT]?.value ?? 0);
  const zoom = zoomIn - zoomOut;
  if (zoom !== 0) {
    // Exponential in dt, matching Q/E: `zoomByFactor` takes a ratio, so the
    // per-second rate becomes a per-frame one by exponentiation rather than by
    // multiplication. Scaling the factor linearly would make the zoom rate
    // depend on the frame rate.
    camera.zoomByFactor((ZOOM_PER_SECOND * ZOOM_TRIGGER_SCALE) ** (zoom * dt));
  }

  // --- right stick drags the mutation rate ---------------------------------
  //
  // **NOT WHILE THE MENU IS OPEN**: there the stick scrolls the list, and
  // letting it do both would rewrite Mutation Scale as a side effect of
  // browsing for a config to load. See the gate in `pump`.
  if (menuOpen) return;
  const [, mutateY] = applyStickDeadzone(0, axes[AXIS_RIGHT_Y] ?? 0);
  if (mutateY !== 0) {
    const status = opts.status();
    const setting = settingFor(CONFIG, 'mutationScale');
    if (status === null || setting === null) return;
    const current = status.editConfig['mutationScale'];
    // Read from the config rather than accumulated locally, so the stick cannot
    // drift away from the value the slider and the panel show. `editConfig` is
    // deliberately populated even with the panel shut -- the mutation overlay
    // needs it for the same reason -- so this is a reliable read in the state a
    // gamepad user is actually in. See `settingsSources`.
    if (typeof current !== 'number') return;

    const lo = setting.lo ?? 0;
    const hi = setting.hi ?? 1;
    // UP INCREASES, so the axis is negated for the reason the pan's is: a pad
    // reports up as negative.
    const delta = -mutateY * MUTATION_PER_SECOND * (hi - lo) * dt;
    const next = Math.min(hi, Math.max(lo, current + delta));
    // Already at the rail: sending the clamped value would be a no-op edit that
    // still opens a coalesced history entry and keeps it alive for as long as
    // the stick is held against the limit.
    if (next === current) return;
    opts.dispatch({ kind: 'editSetting', setting, value: next });
  }
}

/**
 * The discrete bindings, one per press.
 *
 * **EVERY ONE OF THESE SENDS AN EXISTING COMMAND, and not one of them re-states
 * a condition.** `confirmSelection` already refuses when there is nothing to
 * adopt, `randomizeSeed` is inert when `rerollIsNoOp`, and
 * `stepHighlightedCohort` is documented to refuse when no cohort is lit -- so
 * the pad is inert in exactly the states the on-screen controls are greyed in,
 * with no second copy of any rule to drift. That was asked for explicitly of
 * the dpad-up binding ("this shouldn't override the conditions that forbid
 * children") and it is how all of them behave.
 */
function applyButtons(opts: GamepadBindingOptions, downs: ReadonlySet<number>): void {
  if (downs.size === 0) return;
  const { dispatch } = opts;

  // --- the face buttons, named by POSITION ---------------------------------
  //
  // Switch letters in the comments; see the `gamepadMap` header on why index 0
  // is Switch B and Xbox A. The POSITION is the binding.
  if (downs.has(FACE_BOTTOM)) dispatch({ kind: 'setCheckpoint' }); // Switch B
  if (downs.has(FACE_RIGHT)) dispatch({ kind: 'togglePause' }); // Switch A
  if (downs.has(FACE_LEFT)) dispatch({ kind: 'reset' }); // Switch Y

  // --- the top button: reroll, or randomize when there is nothing to reroll --
  //
  // **THE ONE BINDING ON THIS PAD THAT IS STATE-DEPENDENT, and it is a
  // deliberate exception to the rule the rest of this function keeps.**
  //
  // `randomizeSeed` is inert under the all-zero sentinel: the GPU generates
  // behaviour from `mutationSeed` there, so there are no mutations to reroll and
  // `rerollIsNoOp` greys the on-screen Reroll button. In that state the bar
  // swaps the slider's whole group out for `Reroll All Behavior`, which is the
  // action the state DOES support -- so this button follows the bar and sends
  // what the visible control sends. Asked for directly: press Select once to
  // land in randomized behaviour, then keep using the reroll button.
  //
  // **GATED ON `ruleIsGenerated` ALONE, NOT ON `rerollIsNoOp`.** That predicate
  // is true for a second reason -- `mutationScale === 0` -- and redirecting
  // there would be wrong: a zero-scale config has a real authored rule, and the
  // fix the UI offers is to raise the slider, not to throw the rule away.
  // Randomizing behaviour because the variation slider happens to sit at zero
  // would destroy the rule the user is working on, from a button labelled
  // reroll. The sentinel is the only state with nothing to lose.
  //
  // The keyboard deliberately does NOT do this: `F` is inert under the sentinel
  // and `B` is the only key that randomizes, because one key doing two jobs
  // depending on invisible state was a confusion removed on purpose (see the
  // `randomizeSeed` case in `orchestrator.ts`). A gamepad has no `B` within
  // reach of the same thumb, which is what justifies the divergence here.
  if (downs.has(FACE_TOP)) {
    // Switch X
    const status = opts.status();
    const generated = status !== null && status.ruleIsGenerated;
    dispatch(generated ? { kind: 'randomizeBehavior' } : { kind: 'randomizeSeed' });
  }

  // --- clicking the left stick toggles cohort fences -----------------------
  //
  // Reads the LIVE value and inverts it rather than tracking a local flag, for
  // the reason the bar's own fences button does: the panel checkbox edits the
  // same field, and two copies of a boolean is two things to get out of step.
  //
  // `editSetting` rather than a dedicated command because that is what the
  // checkbox and the bar button both send -- the setting registry owns the
  // field, and a third route to it should not invent a fourth vocabulary.
  if (downs.has(STICK_LEFT_CLICK)) {
    const setting = settingFor(CONFIG, 'cohortFences');
    const status = opts.status();
    if (setting !== null && status !== null) {
      const current = status.editConfig['cohortFences'];
      // A missing field means `editConfig` has not been populated yet; toggling
      // from an assumed default would be a coin flip on the user's behalf.
      if (typeof current === 'boolean') {
        opts.dispatch({ kind: 'editSetting', setting, value: !current });
      }
    }
  }

  // --- the shoulder bumpers cycle the grid presets -------------------------
  if (downs.has(BUMPER_LEFT)) stepGrid(opts, -1);
  if (downs.has(BUMPER_RIGHT)) stepGrid(opts, 1);

  // --- the dpad ------------------------------------------------------------
  //
  // UP generates children. The same `confirmSelection` the gold button on the
  // hint bar sends, so the two cannot disagree about when it is available --
  // including the one-cohort "Generate A Child" state, which is the same
  // command there too.
  if (downs.has(DPAD_UP)) dispatch({ kind: 'confirmSelection' });

  // DOWN is two acts under one thumb: back out of a selection if there is one,
  // otherwise step back through history.
  //
  // **DECIDED HERE RATHER THAN BY SENDING BOTH**, because the two commands are
  // not mutually exclusive at the Orchestrator -- `undo` would happily fire
  // alongside a refused `cancelSelection` and step the timeline back when the
  // user only meant to drop a highlight. So the branch is explicit, and it
  // reads the same `highlightedCohort` the hint bar does.
  if (downs.has(DPAD_DOWN)) {
    const status = opts.status();
    const selected = status !== null && status.highlightedCohort !== NO_COHORT;
    dispatch(selected ? { kind: 'cancelSelection' } : { kind: 'undo' });
  }

  // LEFT/RIGHT walk the cohorts, exactly as the arrow keys do -- the same
  // command, so the wrap and the refusal are the Orchestrator's single copy.
  if (downs.has(DPAD_LEFT)) dispatch({ kind: 'stepHighlightedCohort', delta: -1 });
  if (downs.has(DPAD_RIGHT)) dispatch({ kind: 'stepHighlightedCohort', delta: 1 });

  // --- the centre buttons --------------------------------------------------
  if (downs.has(SELECT)) dispatch({ kind: 'randomizeBehavior' });
  // START OPENS THE MENU AND IS HANDLED BY THE CLOSED BRANCH ONLY. Closing is
  // the menu's own business (`GamepadMenu.handle`), because while it is open
  // this function is not reached at all -- see the gate in `pump`.
  if (downs.has(START)) opts.menu.open();
}

/**
 * Send the next grid layout for a bumper press.
 *
 * The cycle itself is `cycleGrid`, which is pure and wraps; what this adds is
 * the question only `Status` can answer -- whether the CURRENT state is on the
 * cycle at all.
 *
 * **A COUNT THAT MATCHES BUT IS NOT ON A GRID IS OFF THE CYCLE.** 16 cohorts
 * scattered at random is not a state any grid button produces, and none is lit
 * for it -- `refreshPopulationGroup` tests both fields for exactly this reason,
 * so the bumpers test both too or they would disagree with the lit state the
 * user can see. Both bumpers then enter at the first entry, as asked.
 */
function stepGrid(opts: GamepadBindingOptions, delta: number): void {
  const status = opts.status();
  if (status === null) return;
  const onGrid = status.editConfig['initialConditions'] === IC.GRID;
  const current = onGrid ? status.cohortCount : null;
  opts.dispatch({ kind: 'setPopulationLayout', cohorts: cycleGrid(current, delta) });
}
