/**
 * The gamepad's on/off switch: a holder that owns the pad's resources and
 * allocates none of them until the user asks.
 *
 * `gamepadBinding.ts` polls and `gamepadMenu.ts` draws; this is the half that
 * decides whether either of them EXISTS. It is the whole subsystem's lifecycle
 * in one place, driven by one boolean -- `Preferences.gamepadEnabled`, which
 * defaults OFF and whose doc comment carries the argument for that default.
 *
 * =============================================================================
 * WHY A HOLDER RATHER THAN AN `if` INSIDE `pump`
 * =============================================================================
 *
 * Gating the poll alone would have been one line, and it would have left every
 * resource allocated for the majority of users who never tick the box:
 *
 *   - `GamepadMenu`'s constructor builds a DOM subtree -- a root, two tab
 *     headers, two scrolling bodies, a footer -- and APPENDS IT TO
 *     `document.body`. That is a permanent node in the live document, plus two
 *     `PreviewSession`s holding four surface tokens.
 *   - `bindGamepad` installs three `window` listeners (`gamepadconnected`,
 *     `gamepaddisconnected`, `blur`) and a `ButtonEdges`.
 *
 * None of it is large. The point is that it is not CONDITIONAL on anything the
 * user chose: a `blur` listener and a body node that exist because the app was
 * opened are exactly what "initialized lazily so we never allocate unless the
 * user opts in" rules out. So the holder keeps `null` until the first enable and
 * returns to `null` on disable, and the modules themselves are reached through a
 * dynamic `import()` -- which is what keeps their ~1500 lines out of the main
 * bundle as well as out of memory. The same technique, and for the same reason,
 * as `recorder.ts`'s mediabunny import in `main.ts`.
 *
 * **IT IS ALSO WHY `dispose()` ON BOTH MODULES EARNED ITS KEEP.** Both already
 * had one; before this switch neither was ever called, because the pad lived as
 * long as the page did. Unticking the box now runs them.
 *
 * =============================================================================
 * THE ASYNC SEAM, AND WHY THE FRAME LOOP NEVER SEES IT
 * =============================================================================
 *
 * `import()` returns a promise, and the two callers are a checkbox and the frame
 * loop -- neither of which can await. So `setEnabled` starts the load and
 * returns immediately, and `pump`/`refresh` are no-ops until it lands. The cost
 * is that the pad is inert for the few milliseconds after the tick, which is
 * below the threshold of a button press and far cheaper than blocking a frame.
 *
 * **THE GENERATION COUNTER IS NOT DEFENSIVE PROGRAMMING.** Ticking the box and
 * unticking it before the import resolves is one double-click, and without the
 * counter the resolution would install a menu into `document.body` and three
 * window listeners that nothing would ever remove -- the switch would be ON in
 * every way except the checkbox. `generation` is bumped by every state change,
 * so a load that resolves into a world that has moved on disposes what it built
 * and installs nothing. See `setEnabled`.
 */

import type { Command, Status } from '../orchestrator/commands.ts';
import type { CameraState } from '../camera/cameraState.ts';
import type { CanvasSize } from '../particleSystem/coords.ts';

/**
 * What the pad needs from the app, minus the pad itself.
 *
 * The same callbacks `bindGamepad` and `GamepadMenu` take, hoisted here so
 * `main.ts` states them ONCE at construction rather than on each enable -- the
 * holder may build the pair several times as the box is ticked and unticked, and
 * a second copy of this wiring is a second thing to drift.
 */
export interface GamepadSupportOptions {
  /** Where app commands go. The same bus the keyboard and the menus use. */
  readonly dispatch: (command: Command) => void;
  /** The live camera, panned and zoomed directly. */
  readonly camera: () => CameraState;
  /** World dimensions, for the pan conversion. */
  readonly canvasSize: () => CanvasSize;
  /**
   * Last frame's status.
   *
   * **NOT `orchestrator.status()`** -- that method DRAINS the pending notice, so
   * calling it from a pad callback eats toasts before the panel can show them.
   * `main.ts` hands over the `Status` the frame already computed. The hazard is
   * documented at both the call site and on `Status.notice`.
   */
  readonly status: () => Status | null;
}

/** The pair, once built. Held together because they are enabled together. */
interface Live {
  readonly pump: (dt: number) => void;
  readonly refresh: (status: Status) => void;
  readonly dispose: () => void;
}

/**
 * The gamepad subsystem, inert until enabled.
 *
 * Construct it unconditionally and cheaply -- this constructor allocates one
 * object and touches neither the DOM nor `window` -- then drive it from the
 * preference each frame. `main.ts` builds it on the desktop layout only, for the
 * reason `gamepadBinding.ts`'s header gives: the bindings reach for controls the
 * touch layout moves or drops.
 */
export class GamepadSupport {
  private readonly opts: GamepadSupportOptions;

  /** The built pair, or null whenever the feature is off or still loading. */
  private live: Live | null = null;

  /** What the preference last said, so the per-frame call is a field compare. */
  private enabled = false;

  /**
   * Bumped by every `setEnabled` and by `dispose`.
   *
   * An in-flight `import()` compares against this when it resolves and discards
   * its work if the number moved. See the header on the double-click this
   * prevents.
   */
  private generation = 0;

  constructor(opts: GamepadSupportOptions) {
    this.opts = opts;
  }

  /** Whether the pad is built and polling. False while an enable is loading. */
  get isActive(): boolean {
    return this.live !== null;
  }

  /**
   * Adopt the `gamepadEnabled` preference.
   *
   * **SAFE AND CHEAP TO CALL EVERY FRAME**, which is how `main.ts` calls it: the
   * guard on `this.enabled` makes an unchanged value a single comparison, so
   * there is no need for a transition hook anywhere in the preference path. That
   * is deliberately unlike `strongLogging`, whose enable is a side effect inside
   * `Orchestrator.adoptPreferences` -- that one opens a database and must happen
   * exactly once per flip, while this one is idempotent and the frame loop
   * already has the `Status` in hand.
   */
  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    const generation = ++this.generation;

    if (!enabled) {
      // Synchronous, and it must be: the menu's node and the window listeners
      // have to be gone by the time the checkbox has visibly moved, and an
      // in-flight import is already handled by the generation bump above.
      this.teardown();
      return;
    }

    // DETACHED, not awaited -- see the header's note on the async seam. The
    // `void` is what says the floating promise is intentional.
    void this.build(generation);
  }

  /**
   * Poll the pad for one frame. A no-op until the modules have landed.
   *
   * Takes `dt` rather than a timestamp because every rate in `gamepadMap.ts` is
   * per-second and the frame loop has already computed the delta.
   */
  pump(dt: number): void {
    this.live?.pump(dt);
  }

  /**
   * Reconcile the menu against this frame's status. A no-op while inert.
   *
   * Per-frame for the reason `PreviewSession.sync` documents: reconciling once a
   * frame makes a highlight moved two rows one apply rather than an apply and a
   * restore, which would flicker the config back on every row crossed.
   */
  refresh(status: Status): void {
    this.live?.refresh(status);
  }

  /**
   * Drop everything, for good. Idempotent.
   *
   * Bumps the generation like `setEnabled` does, so a page teardown that lands
   * mid-import does not get a menu appended to a body nobody is looking at.
   */
  dispose(): void {
    this.enabled = false;
    this.generation += 1;
    this.teardown();
  }

  /**
   * Fetch the two modules and wire them together.
   *
   * The import is a single `Promise.all` rather than two awaits, so the two
   * chunks are fetched in parallel -- and `gamepadBinding.ts` imports the menu's
   * type only, so there is no ordering requirement between them.
   */
  private async build(generation: number): Promise<void> {
    // **THE `try` COVERS THE CONSTRUCTION AS WELL AS THE FETCH, and the second
    // half is the one that earns it.** A failed chunk fetch is the obvious
    // hazard (an offline reload against a stale cache), but `new GamepadMenu`
    // touches `document.body` and `bindGamepad` touches `window` -- so any
    // environment without them throws HERE, after a perfectly successful
    // import. That is not hypothetical: it is what server-side rendering, a
    // worker, and this module's own unit tests all look like.
    //
    // Either way the outcome is the same and is the right one: the switch is an
    // opt-in extra and the mouse and keyboard are untouched, so a pad that does
    // not work beats an app that does not run. Reported rather than swallowed,
    // because a checkbox that silently does nothing is unexplainable otherwise.
    try {
      const [{ bindGamepad }, { GamepadMenu }] = await Promise.all([
        import('./gamepadBinding.ts'),
        import('./gamepadMenu.ts'),
      ]);

      // CHECKED AFTER THE AWAIT AND BEFORE THE FIRST ALLOCATION. The world moved
      // while we were fetching: the box was unticked, or ticked and unticked.
      // Build NOTHING -- see the header on the double-click this prevents.
      if (generation !== this.generation) return;
      // Belt and braces against a double enable: `setEnabled`'s guard already
      // makes two enables in a row impossible, so this is unreachable rather
      // than merely unlikely. It costs one comparison, and the alternative is a
      // leaked menu -- the one failure in this file with no visible symptom.
      if (this.live !== null) return;

      const menu = new GamepadMenu({
        send: (command) => this.opts.dispatch(command),
      });
      const binding = bindGamepad({
        dispatch: (command) => this.opts.dispatch(command),
        camera: () => this.opts.camera(),
        canvasSize: () => this.opts.canvasSize(),
        status: () => this.opts.status(),
        menu,
      });

      this.live = {
        pump: (dt) => binding.pump(dt),
        refresh: (status) => menu.refresh(status),
        // **THE BINDING FIRST, THEN THE MENU.** Disposing the menu while the
        // binding is still installed would leave a poll able to reach a
        // detached surface; the reverse order cannot happen, since nothing
        // polls once the listeners are gone. The menu's own `dispose` closes it
        // first, which is what restores an un-accepted preview -- so unticking
        // the box mid-browse puts the config back rather than leaving the
        // preview loaded as though it had been committed. See
        // `GamepadMenu.close`.
        dispose: () => {
          binding.dispose();
          menu.dispose();
        },
      };
    } catch (e) {
      console.warn(`Could not enable gamepad support: ${String(e)}`);
      // **THE HOLDER IS PUT BACK IN ITS OFF STATE, not merely left alone.** A
      // throw from `bindGamepad` lands with the menu already built and appended
      // to the body, and `this.live` not yet assigned -- so without this the
      // node would be orphaned in the document with nothing holding a reference
      // to dispose it. `teardown` covers the case where the assignment did
      // happen; clearing `enabled` is what lets a later re-tick retry rather
      // than being swallowed by `setEnabled`'s guard.
      this.enabled = false;
      this.teardown();
    }
  }

  /** Drop the built pair, if there is one. */
  private teardown(): void {
    const live = this.live;
    if (live === null) return;
    // CLEARED BEFORE DISPOSING, so a `pump` reentered from anything the dispose
    // triggers -- the menu's close dispatches a restore command -- cannot reach
    // a half-torn-down binding.
    this.live = null;
    live.dispose();
  }
}
