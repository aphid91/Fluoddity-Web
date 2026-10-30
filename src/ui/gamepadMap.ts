/**
 * The gamepad layout, its tuning, and the edge detection. No DOM, no commands.
 *
 * The same split this directory makes everywhere else: `gamepadMap.ts` DECIDES
 * and `gamepadBinding.ts` acts, so everything with a judgement in it is
 * testable under `node --test`. See `inputTracker.ts`/`inputBinding.ts` and
 * `touchGestures.ts`/`touchBinding.ts` -- this is the third pair, and it holds
 * to the same rule for the same reason.
 *
 * =============================================================================
 * WHY A POLLED SOURCE RATHER THAN LISTENERS
 * =============================================================================
 *
 * The Gamepad API has no input events at all: `navigator.getGamepads()` returns
 * a fresh immutable snapshot and a held stick fires nothing. So this is polled
 * once per frame from `main.ts`, exactly as `touch?.pump(now)` is and for the
 * same reason stated there -- a gesture with no event behind it has to be
 * asked about, and the frame loop already owns the clock.
 *
 * That makes the frame loop the ONLY clock here. Nothing in this file reads
 * `performance.now()`; rates arrive as `dt` from the caller, so a gamepad pan
 * moves at the same speed at 60fps and 144fps. This is the same discipline
 * `applyCameraKeys` keeps for WASD.
 *
 * =============================================================================
 * STANDARD MAPPING, AND THE SWITCH CONTROLLER'S FACE BUTTONS
 * =============================================================================
 *
 * The indices below are the W3C "standard" mapping, which Chrome and Firefox
 * both report for a Switch Pro Controller over both USB and Bluetooth. In that
 * mapping the face buttons are named by POSITION, not by the letter printed on
 * the pad:
 *
 *     index 0  BOTTOM face button
 *     index 1  RIGHT  face button
 *     index 2  LEFT   face button
 *     index 3  TOP    face button
 *
 * **A Switch pad's letters sit in the opposite arrangement to an Xbox pad's**,
 * which is the one thing in this file most likely to be "corrected" into a bug.
 * Nintendo puts B at the bottom and A at the right; Microsoft puts A at the
 * bottom and B at the right. Index 0 is therefore Switch B and Xbox A -- the
 * same physical thumb position, two different letters.
 *
 * The constants are consequently named for POSITION (`FACE_BOTTOM`), and the
 * requested bindings were given in Switch letters with their positions stated:
 * "B button (bottom)", "A button (right)", "Y button (left)", "X button (top)".
 * Those positions are what is encoded, so the bindings land on the same thumb
 * positions on any pad -- and an Xbox user gets A/B/X/Y where a Switch user
 * gets B/A/Y/X, which is correct: the gesture is the position.
 */

/** Standard-mapping button indices, named by POSITION. See the header. */
export const FACE_BOTTOM = 0;
export const FACE_RIGHT = 1;
export const FACE_LEFT = 2;
export const FACE_TOP = 3;
export const BUMPER_LEFT = 4;
export const BUMPER_RIGHT = 5;
export const TRIGGER_LEFT = 6;
export const TRIGGER_RIGHT = 7;
export const SELECT = 8;
export const START = 9;
/** Clicking the left stick in. `L3` on a PlayStation pad, `LS` on an Xbox one. */
export const STICK_LEFT_CLICK = 10;
export const DPAD_UP = 12;
export const DPAD_DOWN = 13;
export const DPAD_LEFT = 14;
export const DPAD_RIGHT = 15;

/** Standard-mapping axis indices. */
export const AXIS_LEFT_X = 0;
export const AXIS_LEFT_Y = 1;
export const AXIS_RIGHT_X = 2;
export const AXIS_RIGHT_Y = 3;

/**
 * =============================================================================
 * TUNING. Every number a user might want to change is in this one block.
 * =============================================================================
 *
 * Asked for explicitly: "just set some sensible default in a single location so
 * I can tweak the value later". So these are the whole of the feel, and nothing
 * below this block hard-codes a rate or a threshold.
 */

/**
 * Stick deflection below this is treated as zero. "Sizeable", as requested.
 *
 * **THE MOST IMPORTANT NUMBER HERE, and not merely a comfort setting.** A worn
 * or drifting stick rests at a small non-zero value forever, and because the
 * camera pan is a RATE, any leak past this threshold pans the view continuously
 * for as long as the page is open -- a slow drift with no visible cause and
 * nothing the user can do to stop it. 0.25 is well clear of the resting error
 * of a tired analog stick.
 */
export const STICK_DEADZONE = 0.25;

/**
 * Trigger pressure below this does not zoom. Also deliberately sizeable.
 *
 * Switch triggers are reported as digital-ish by some drivers (0 or 1) and as
 * analog by others; a threshold works for both, where a raw multiply would make
 * the digital case jump to full speed instantly.
 */
export const TRIGGER_DEADZONE = 0.25;

/**
 * Buttons compare against this to count as pressed.
 *
 * Lower than the trigger deadzone on purpose: this is the DIGITAL test, used
 * for face buttons and the dpad, where anything off the rest position is a
 * deliberate press. The triggers use their own, larger threshold because they
 * are squeezed progressively and a light rest of the finger is not an intent.
 */
export const BUTTON_THRESHOLD = 0.5;

/**
 * Pan and zoom rates at full deflection.
 *
 * **RE-EXPORTED FROM THE CAMERA, NOT DECLARED HERE**, and that is the one
 * tuning decision in this block that is deliberately not ours to make. A stick
 * at full tilt and a held `W` are two routes to one act, so a second copy of
 * the speed would let them disagree -- and they would disagree SILENTLY, since
 * nothing compares them. `cameraState.ts` is where the camera's feel lives
 * (`PAN_PER_SECOND` is documented there as the rate `panByFraction` expects),
 * so a gamepad multiplier on top of it is how this file scales it.
 *
 * To make the sticks faster or slower than the keyboard, change the two
 * multipliers below rather than these -- editing the camera's constants would
 * move WASD and Q/E with them.
 */
export { PAN_PER_SECOND, ZOOM_PER_SECOND } from '../camera/cameraState.ts';

/**
 * Stick pan speed as a multiple of the keyboard's rate.
 *
 * 1 means a full tilt covers exactly what a held `W` does. A separate knob from
 * the camera constant so the two inputs can be tuned apart without either one
 * redefining the other.
 */
export const PAN_STICK_SCALE = 1;

/** Trigger zoom speed as a multiple of the keyboard's Q/E rate. See above. */
export const ZOOM_TRIGGER_SCALE = 1;

/**
 * Right stick mutation-rate travel, in units of the slider's FULL RANGE per
 * second at full deflection.
 *
 * "Rate based, for speed" as asked. 0.5 crosses the whole range in two seconds
 * at full tilt, which is quick enough to be useful and slow enough to land on a
 * value deliberately -- and the deadzone means a resting stick never touches
 * the single most consequential control in the app.
 */
export const MUTATION_PER_SECOND = 0.5;

/**
 * Right-stick scroll speed inside the gamepad menu, in ROWS PER SECOND at full
 * deflection.
 *
 * Asked for as "a faster, continuous scroll of the list (like pressing up/down
 * on the dpad over and over, but with analog speed)". 12 rows/second at full
 * tilt crosses a 175-entry category in about fifteen seconds, and a half-tilt
 * is a readable six rows a second.
 *
 * **THE FLOOR MATTERS AS MUCH AS THE CEILING.** Because the deadzone rescales
 * to 0 at the threshold, a stick barely past it yields a fraction of a row per
 * second -- so the scroll eases in rather than leaping, and a gentle push can
 * still land on a single row. See `MenuScroll`, which banks the fraction.
 */
export const MENU_SCROLL_ROWS_PER_SECOND = 12;

/**
 * Turns a continuous stick deflection into whole row steps.
 *
 * **WHY THIS IS A CLASS AND NOT A MULTIPLY.** A list index is an integer, and
 * at 12 rows/second a 60fps frame is worth 0.2 of a row -- so rounding each
 * frame independently gives either zero (`Math.round(0.2)`) or twelve times too
 * many (`Math.ceil`). Truncating per frame scrolls not at all. The fraction has
 * to be BANKED across frames and spent when it reaches a whole row, which is
 * the same accumulator a scroll-wheel-to-notches conversion needs.
 *
 * Pure, and the reason the scroll is testable without a pad or a clock.
 */
export class MenuScroll {
  /** Unspent row fraction, always within (-1, 1). */
  private carry = 0;

  /**
   * Whole rows to move this frame, given a deadzoned axis and a frame delta.
   *
   * Returns a signed integer, usually 0. `axis` is expected to have been
   * through `applyStickDeadzone` already -- this does no thresholding, so a
   * drifting stick passed in raw would scroll the list forever.
   */
  step(axis: number, dt: number): number {
    if (axis === 0 || dt <= 0) {
      // **RELEASING THE STICK DROPS THE BANK.** Keeping it would make the next
      // push start part-way to a row, so the first flick after a pause would
      // jump by one more row than it earned -- which reads as the list
      // overshooting whenever you stop and start.
      this.carry = 0;
      return 0;
    }
    this.carry += axis * MENU_SCROLL_ROWS_PER_SECOND * dt;
    // `trunc`, not `floor`: the carry is signed, and `floor(-0.4)` would spend
    // a row the stick has not yet earned in the negative direction.
    const rows = Math.trunc(this.carry);
    this.carry -= rows;
    return rows;
  }

  /** Forget the banked fraction. For a pane switch or a menu close. */
  reset(): void {
    this.carry = 0;
  }
}

/**
 * The cohort counts the bumpers cycle through.
 *
 * The same three the on-screen grid buttons offer, and in the same order, so
 * the bumpers walk the row the user can see. `setPopulationLayout` takes the
 * count directly, so this list IS the binding -- adding a fourth grid button
 * means adding its count here and nothing else.
 */
export const GRID_CYCLE: readonly number[] = [1, 4, 16];

/**
 * Where a bumper press lands when the current layout is none of `GRID_CYCLE`.
 *
 * Asked for directly: "just start on 1 if it was in a non-enumerated state to
 * start". A config at 64 cohorts, or at 16 cohorts scattered at random rather
 * than on a grid, is outside the cycle -- there is no "next" from a position
 * that is not on the list, so both bumpers enter at the first entry rather than
 * guessing at a nearest neighbour.
 */
const CYCLE_ENTRY = 0;

/**
 * The next cohort count for a bumper press, wrapping at both ends.
 *
 * `current` is the live count, or `null` when the layout is not a grid at all
 * -- which is NOT the same question as the count matching. Both are "off the
 * cycle" and both enter at `CYCLE_ENTRY`; the caller distinguishes them because
 * only it can see `initialConditions`.
 *
 * Wraps, as asked. Pure and total: every input returns a member of
 * `GRID_CYCLE`, so a caller can send the result without checking it.
 */
export function cycleGrid(current: number | null, delta: number): number {
  const index = current === null ? -1 : GRID_CYCLE.indexOf(current);
  if (index < 0) return GRID_CYCLE[CYCLE_ENTRY] as number;
  const size = GRID_CYCLE.length;
  // `+ size` before the modulo: JavaScript's `%` keeps the sign of the left
  // operand, so a left bumper at index 0 would otherwise give -1 and index off
  // the front of the array rather than wrapping to the end.
  return GRID_CYCLE[(((index + delta) % size) + size) % size] as number;
}

/** A stick's two axes after the deadzone, or `[0, 0]`. */
export type Stick = readonly [number, number];

/**
 * Apply the deadzone RADIALLY and rescale what is left to a full 0..1.
 *
 * **RADIAL, NOT PER-AXIS, and the difference is visible.** Testing each axis
 * alone leaves a cross-shaped dead region: a stick pushed diagonally at 0.2 on
 * both axes is a deliberate diagonal of magnitude 0.28, and a per-axis test
 * would zero both and refuse to move. It also makes the deadzone's shape a
 * square, so the speed at which motion begins depends on the direction pushed.
 *
 * The RESCALE is what keeps the control continuous. Without it, motion starts
 * abruptly at `STICK_DEADZONE` of full speed the instant the stick leaves the
 * dead region -- a jump from nothing to a quarter speed. Subtracting the
 * deadzone and dividing by what remains means the output rises from exactly 0
 * at the threshold to exactly 1 at full deflection.
 */
export function applyStickDeadzone(x: number, y: number, deadzone = STICK_DEADZONE): Stick {
  const magnitude = Math.hypot(x, y);
  if (!(magnitude > deadzone)) return [0, 0];
  // Clamped at 1: a stick can report slightly past full deflection on some
  // drivers, and an un-clamped value would pan faster than the tuning says.
  const scaled = Math.min(1, (magnitude - deadzone) / (1 - deadzone));
  return [(x / magnitude) * scaled, (y / magnitude) * scaled];
}

/**
 * A trigger's pressure past its deadzone, rescaled to 0..1.
 *
 * One axis, so there is no radial question -- but the rescale matters for the
 * reason it does on the sticks: zoom should ease in from nothing rather than
 * begin at a quarter speed.
 */
export function applyTriggerDeadzone(value: number, deadzone = TRIGGER_DEADZONE): number {
  if (!(value > deadzone)) return 0;
  return Math.min(1, (value - deadzone) / (1 - deadzone));
}

/**
 * Button edges between two polls.
 *
 * **THE REASON THIS CLASS EXISTS: a polled source has no down-edge of its own.**
 * Every discrete binding here -- pause, reset, checkpoint, the dpad, the
 * bumpers -- must fire ONCE per press, and a poll that only knows "held" would
 * fire it every frame: sixty resets a second for one thumb press. So the
 * previous frame's state is kept and the transition is what dispatches.
 *
 * NO AUTO-REPEAT, which is a deliberate divergence from the keyboard. The
 * hotkey table's one-shots do repeat, because `keysPressed` includes the OS's
 * key-repeat and holding `R` re-resetting is reasonable there. A gamepad gets
 * no repeat events from anywhere, so repeat here would have to be invented
 * with a timer -- and inventing it for `reset` or `randomizeBehavior` would
 * make a leaned-on thumb destroy a session's work. The dpad cohort stepper is
 * the one binding a user might want repeat on; it is left without, so that
 * every discrete binding behaves identically.
 */
export class ButtonEdges {
  /** Pressed state at the previous poll, by button index. */
  private previous = new Set<number>();

  /**
   * Swallow the current state without reporting any edges.
   *
   * For the frame a pad connects, and for the frame the window regains focus:
   * a button already held at that moment is not a press that just happened, and
   * reporting it would fire a binding the user did not perform during this
   * session. The same reasoning as `InputTracker.onFocusLost`.
   */
  adopt(pressed: Iterable<number>): void {
    this.previous = new Set(pressed);
  }

  /** Clear history, so the next poll adopts rather than reports. */
  reset(): void {
    this.previous.clear();
  }

  /**
   * The indices that went down since the last poll.
   *
   * Returns a Set so a caller can test several bindings against one poll
   * without rescanning, and takes the full pressed set rather than a gamepad so
   * this stays DOM-free.
   */
  pressedSince(pressed: Iterable<number>): Set<number> {
    const now = new Set(pressed);
    const edges = new Set<number>();
    for (const index of now) {
      if (!this.previous.has(index)) edges.add(index);
    }
    this.previous = now;
    return edges;
  }
}

/**
 * Which button indices of a snapshot count as pressed.
 *
 * Reads `value` rather than `pressed` so the threshold is ours and uniform.
 * Some drivers report a trigger as `pressed: true` at the faintest touch, which
 * would make the triggers' deadzone a lie wherever a binding tested the flag.
 *
 * Typed structurally -- a `{ readonly value: number }[]` -- so `node --test`
 * can call it with plain objects. There is no `GamepadButton` in that
 * environment, and nothing here needs one.
 */
export function pressedButtons(
  buttons: readonly { readonly value: number }[],
  threshold = BUTTON_THRESHOLD,
): Set<number> {
  const pressed = new Set<number>();
  for (let index = 0; index < buttons.length; index += 1) {
    const button = buttons[index];
    if (button !== undefined && button.value >= threshold) pressed.add(index);
  }
  return pressed;
}
