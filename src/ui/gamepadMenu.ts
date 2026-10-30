/**
 * The Start-button menu: two browsable lists, driven entirely by the pad.
 *
 * Opened by Start, closed by Start / the two UPPER face buttons. The dpad walks
 * the highlight and switches pane; the two LOWER face buttons accept it.
 *
 * =============================================================================
 * WHY THIS IS ITS OWN SURFACE RATHER THAN THE MENU BAR DRIVEN BY A PAD
 * =============================================================================
 *
 * `menuBar.ts` already browses these two collections, and reusing it was the
 * obvious first thought. It does not survive contact with a gamepad: that bar's
 * entire preview model is `mouseenter`/`mouseleave` writing `hoveredConfig`,
 * which `refresh` reconciles once per frame. A pad has no cursor, so there is
 * nothing to hover -- driving it would mean synthesising mouse events at rows,
 * or adding a parallel "highlighted" concept to a file that already carries a
 * touch path beside its mouse path. A third input model inside those branches
 * is how that file becomes unreadable.
 *
 * **WHAT IS REUSED IS EVERYTHING THAT MATTERS**, because none of it lives in
 * the bar: `PreviewSession` is the hover-preview contract (snapshot / apply /
 * restore / commit), and the commands are the same `previewConfig`,
 * `loadConfig` and `loadCheckpoint` the mouse sends. So a gamepad load and a
 * mouse load are the same act through the same bus, and the preview a highlight
 * shows is the same preview a hover shows -- which is what was asked for: "the
 * highlighted element should be previewed as if it were hovered".
 *
 * =============================================================================
 * THE FOOTPRINT IS THE MENU BAR'S, AND DELIBERATELY SMALL
 * =============================================================================
 *
 * Asked for directly: "Just reuse the menu bar, at least location footprint. we
 * don't want some fullscreen thing blocking our previews." So this is a panel
 * in the top-left under the bar, sized like a dropdown -- not an overlay. The
 * preview is the whole point of the menu, and a surface that covered the canvas
 * would hide the thing being auditioned.
 *
 * It is also why the ANALOG bindings stay live while this is open (see
 * `gamepadBinding.pump`): panning and zooming a previewed config is exactly
 * what someone browsing with a pad wants to do.
 */

import { PreviewSession } from './previewSession.ts';
import {
  FACE_BOTTOM,
  FACE_LEFT,
  FACE_RIGHT,
  FACE_TOP,
  DPAD_DOWN,
  DPAD_LEFT,
  DPAD_RIGHT,
  DPAD_UP,
  START,
} from './gamepadMap.ts';
import type { Command, Status } from '../orchestrator/commands.ts';

/** One config row, flattened out of `Status.configCategories`. */
interface ConfigItem {
  readonly category: string;
  readonly name: string;
}

/** Which pane has the highlight. Switched with dpad left/right. */
type Pane = 'files' | 'checkpoints';

export interface GamepadMenuOptions {
  readonly send: (command: Command) => void;
}

export class GamepadMenu {
  private readonly opts: GamepadMenuOptions;
  private readonly root: HTMLElement;
  private readonly filesBody: HTMLElement;
  private readonly checkpointsBody: HTMLElement;
  private readonly filesTab: HTMLElement;
  private readonly checkpointsTab: HTMLElement;

  /**
   * Whether the menu is up.
   *
   * `shown` rather than `open`, because `open()` is the method that raises it
   * and a field of the same name would shadow it.
   */
  private shown = false;
  private pane: Pane = 'files';

  /**
   * The two collections, refreshed from `Status` each frame while open.
   *
   * Held as flat arrays rather than read from the DOM: the highlight is an
   * INDEX into these, and asking the DOM for its own rows would make the
   * highlight depend on render order rather than on the data.
   */
  private files: readonly ConfigItem[] = [];
  private checkpoints: readonly { readonly name: string; readonly key: number }[] = [];

  /**
   * The highlighted index per pane, or -1 when the pane is empty.
   *
   * **ONE PER PANE, not one shared.** Switching panes and coming back should
   * return to where you were; a single index would also mean a 12-deep file
   * list could point past the end of a 2-deep checkpoint list, which
   * `clampHighlights` would then have to silently rewrite on every switch.
   */
  private fileIndex = -1;
  private checkpointIndex = -1;

  /**
   * The preview sessions, one per collection.
   *
   * TWO, for the reason `menuBar.ts` has two: each takes its own snapshot, so
   * browsing one pane cannot clobber the other's restore point. The `keyOf`
   * functions differ because a config is identified by category+name and a
   * checkpoint by its numeric key.
   */
  private readonly filePreview: PreviewSession<ConfigItem, string>;
  private readonly checkpointPreview: PreviewSession<number, number>;

  constructor(opts: GamepadMenuOptions) {
    this.opts = opts;

    // **ITS OWN SURFACE TOKENS, NOT THE MENU BAR'S `load`/`checkpoint`.** Both
    // of this menu's sessions stay open for as long as it is up, so sharing a
    // token with the mouse menus would let a File menu opened mid-browse
    // overwrite a snapshot that is still owed a restore -- the precise bug
    // `PREVIEW_SURFACES` documents. Four tokens, four independent slots.
    this.filePreview = new PreviewSession<ConfigItem, string>(
      {
        onSnapshot: () => opts.send({ kind: 'snapshotConfigs', surface: 'gamepadLoad' }),
        onRestore: () => opts.send({ kind: 'restoreConfigs', surface: 'gamepadLoad' }),
        onApply: (item) =>
          opts.send({
            kind: 'previewConfig',
            category: item.category,
            name: item.name,
            surface: 'gamepadLoad',
          }),
      },
      (item) => `${item.category}/${item.name}`,
    );

    this.checkpointPreview = new PreviewSession<number, number>(
      {
        onSnapshot: () =>
          opts.send({ kind: 'snapshotConfigs', surface: 'gamepadCheckpoint' }),
        onRestore: () =>
          opts.send({ kind: 'restoreConfigs', surface: 'gamepadCheckpoint' }),
        // The same command the menu bar's checkpoint hover sends: a checkpoint
        // preview IS a clipboard apply, and it touches no history.
        onApply: (key) => opts.send({ kind: 'clipboardApply', key }),
      },
      (key) => key,
    );

    // --- the DOM ----------------------------------------------------------
    this.root = document.createElement('div');
    this.root.id = 'fluoddity-gamepad-menu';
    this.root.style.cssText = ROOT_CSS;

    const tabs = document.createElement('div');
    tabs.style.cssText = TABS_CSS;
    this.filesTab = tabHeader('Files');
    this.checkpointsTab = tabHeader('Checkpoints');
    tabs.append(this.filesTab, this.checkpointsTab);

    this.filesBody = document.createElement('div');
    this.filesBody.style.cssText = BODY_CSS;
    this.checkpointsBody = document.createElement('div');
    this.checkpointsBody.style.cssText = BODY_CSS;

    const footer = document.createElement('div');
    footer.style.cssText = FOOTER_CSS;
    // Names the POSITIONS rather than the letters, for the reason the bindings
    // are keyed on position: the letters differ between a Switch pad and an
    // Xbox pad, and a hint naming one would be wrong on the other. See the
    // `gamepadMap` header.
    footer.textContent = '↑↓ choose · ←→ pane · lower/right: load · upper: close';

    this.root.append(tabs, this.filesBody, this.checkpointsBody, footer);
    document.body.append(this.root);
  }

  get isOpen(): boolean {
    return this.shown;
  }

  /**
   * Show the menu and begin both preview sessions.
   *
   * BOTH sessions start, not just the visible pane's: `begin()` is what takes
   * the snapshot, and a pane switched to later would otherwise apply a preview
   * with no restore point behind it -- so closing would leave the previewed
   * config loaded as though it had been committed.
   */
  open(): void {
    if (this.shown) return;
    this.shown = true;
    this.root.style.display = 'block';
    this.filePreview.begin();
    this.checkpointPreview.begin();
  }

  /**
   * Hide the menu, restoring whatever was being previewed.
   *
   * `end()` on both sessions is what undoes an un-accepted preview -- and it
   * is deliberately a no-op when nothing was ever applied, so opening the menu
   * and closing it again does NOT reset the simulation. That guard lives in
   * `PreviewSession.end`, which documents the failure it prevents.
   */
  close(): void {
    if (!this.shown) return;
    this.shown = false;
    this.root.style.display = 'none';
    this.filePreview.end();
    this.checkpointPreview.end();
  }

  /**
   * One frame's pad edges. Called only while open -- see `gamepadBinding.pump`.
   *
   * Takes already-edged indices rather than the pad, so this file needs no
   * notion of polling and can be driven from a test with a plain Set.
   */
  handle(downs: ReadonlySet<number>): void {
    if (downs.size === 0) return;

    // CLOSE FIRST, and return immediately: Start and the two upper face buttons
    // all close, and letting a close fall through to the accept below would
    // load whatever was highlighted on the way out.
    if (downs.has(START) || downs.has(FACE_TOP) || downs.has(FACE_LEFT)) {
      this.close();
      return;
    }

    // ACCEPT: the two LOWER/RIGHT face buttons, as asked ("Pressing A or B
    // (bottom or right buttons) should accept the current highlight"). Those
    // are the same two positions that mean checkpoint and pause outside this
    // menu -- which is safe precisely because the menu owns the buttons while
    // it is open.
    if (downs.has(FACE_BOTTOM) || downs.has(FACE_RIGHT)) {
      this.accept();
      return;
    }

    if (downs.has(DPAD_LEFT)) this.pane = 'files';
    if (downs.has(DPAD_RIGHT)) this.pane = 'checkpoints';
    if (downs.has(DPAD_UP)) this.step(-1);
    if (downs.has(DPAD_DOWN)) this.step(1);
  }

  /**
   * Move the active pane's highlight, wrapping at both ends.
   *
   * Wraps for the reason the cohort stepper does: stopping dead at the end
   * makes the last row feel like a wall when the point of the control is to
   * walk the list. An empty pane has nothing to move, and `-1` stays `-1`.
   */
  private step(delta: number): void {
    const length = this.pane === 'files' ? this.files.length : this.checkpoints.length;
    if (length === 0) return;
    const current = this.pane === 'files' ? this.fileIndex : this.checkpointIndex;
    // `+ length` before the modulo, for the reason `cycleGrid` needs it:
    // JavaScript's `%` keeps the dividend's sign, so stepping up from 0 would
    // give -1 rather than wrapping to the end.
    const next = current < 0 ? 0 : (((current + delta) % length) + length) % length;
    if (this.pane === 'files') this.fileIndex = next;
    else this.checkpointIndex = next;
  }

  /**
   * Load the highlighted item and close.
   *
   * `commit` BEFORE the load command, and that order is load-bearing: it drops
   * the session's snapshot so the `end()` inside `close()` cannot restore over
   * the config just chosen. `PreviewSession`'s header calls this out as the row
   * that is easy to get wrong and silent when it is -- the user sees their
   * choice load and then immediately unload.
   */
  private accept(): void {
    if (this.pane === 'files') {
      const item = this.files[this.fileIndex];
      // Nothing highlighted -- an empty list, as the checkpoint pane often is.
      // Closing anyway would be a reasonable alternative; staying open is the
      // better one, since a press that cannot do what it says should not also
      // dismiss the surface the user is reading.
      if (item === undefined) return;
      this.filePreview.commit(`${item.category}/${item.name}`);
      this.opts.send({ kind: 'loadConfig', category: item.category, name: item.name });
    } else {
      const checkpoint = this.checkpoints[this.checkpointIndex];
      if (checkpoint === undefined) return;
      this.checkpointPreview.commit(checkpoint.key);
      this.opts.send({ kind: 'loadCheckpoint', key: checkpoint.key });
    }
    this.close();
  }

  /**
   * Once per frame: re-read the collections, repaint, and sync the previews.
   *
   * **THE PREVIEW SYNC IS WHY THIS IS PER-FRAME RATHER THAN EVENT-DRIVEN**, and
   * it is the same reasoning `PreviewSession.sync` documents for the mouse: a
   * highlight that moved two rows in one frame would otherwise apply and
   * restore in between, flickering the config back to the original on every row
   * crossed. Driving it from one reconcile point per frame makes a move from
   * row A to row B exactly one apply.
   */
  refresh(status: Status): void {
    if (!this.shown) return;

    this.files = flattenConfigs(status);
    this.checkpoints = status.checkpoints;
    this.clampHighlights();
    this.paint();

    // Only the ACTIVE pane previews. Handing the inactive pane's session its
    // own highlight would apply two configs per frame, each clobbering the
    // other -- and the one you could see would not be the one that won.
    // `sync(null)` on the inactive side restores its snapshot, which is the
    // honest answer to "this pane is not showing anything".
    if (this.pane === 'files') {
      this.filePreview.sync(this.files[this.fileIndex] ?? null);
      this.checkpointPreview.sync(null);
    } else {
      this.filePreview.sync(null);
      this.checkpointPreview.sync(this.checkpoints[this.checkpointIndex]?.key ?? null);
    }
  }

  /**
   * Keep both indices inside their lists.
   *
   * Needed because the collections change under the highlight: saving a config
   * grows the file list, and `deleteCheckpoint` shrinks the other -- so an
   * index valid last frame can point past the end of this frame's array. An
   * EMPTY list goes to -1 rather than 0, since "highlighted" has to be false
   * when there is nothing to highlight; a non-empty list that lost its
   * highlight enters at the first row.
   */
  private clampHighlights(): void {
    this.fileIndex =
      this.files.length === 0 ? -1 : Math.min(Math.max(0, this.fileIndex), this.files.length - 1);
    this.checkpointIndex =
      this.checkpoints.length === 0
        ? -1
        : Math.min(Math.max(0, this.checkpointIndex), this.checkpoints.length - 1);
  }

  /**
   * Rebuild both lists' rows.
   *
   * **REBUILT WHOLESALE EVERY FRAME, WHICH `menuBar.ts` MUST NOT DO AND THIS
   * CAN.** That file guards its rebuild behind a catalog signature because
   * replacing the row under the cursor sixty times a second means `mouseenter`
   * never fires on a node that lives long enough to be hovered. Nothing here
   * listens for anything -- the pad is the only input and the highlight is an
   * index, not a DOM state -- so there is no listener to lose and no hover to
   * break. Row counts are in the tens.
   */
  private paint(): void {
    const filesActive = this.pane === 'files';
    this.filesTab.style.cssText = filesActive ? TAB_ACTIVE_CSS : TAB_CSS;
    this.checkpointsTab.style.cssText = filesActive ? TAB_CSS : TAB_ACTIVE_CSS;

    // Only the active pane's body is shown. Both panes at once would double the
    // footprint, and the footprint is the constraint this surface was given.
    this.filesBody.style.display = filesActive ? 'block' : 'none';
    this.checkpointsBody.style.display = filesActive ? 'none' : 'block';

    const body = filesActive ? this.filesBody : this.checkpointsBody;
    body.textContent = '';

    if (filesActive) {
      if (this.files.length === 0) {
        body.append(emptyRow('no configs found'));
        return;
      }
      this.files.forEach((item, index) => {
        body.append(
          listRow(`${item.category} / ${item.name}`, index === this.fileIndex),
        );
      });
    } else {
      if (this.checkpoints.length === 0) {
        // The state the request anticipated -- "Checkpoints might be empty".
        // It names the key that creates one rather than only reporting the
        // absence, since an empty list with no way out of it is a dead end.
        body.append(emptyRow('no checkpoints this session (C to set one)'));
        return;
      }
      this.checkpoints.forEach((checkpoint, index) => {
        body.append(listRow(checkpoint.name, index === this.checkpointIndex));
      });
    }

    // Keep the highlight in view: a list taller than `max-height` scrolls, and
    // a highlight walked past the fold would otherwise be invisible while the
    // preview it drives kept changing the picture.
    const active = body.querySelector<HTMLElement>('[data-highlighted="true"]');
    active?.scrollIntoView({ block: 'nearest' });
  }

  dispose(): void {
    // Ends the sessions before the DOM goes, so a surface torn down mid-preview
    // still restores what it was auditioning rather than leaving it applied.
    this.close();
    this.root.remove();
  }
}

/**
 * `Status.configCategories` as one ordered list.
 *
 * The highlight is a single index, so the two-level catalog has to be flattened
 * -- and the ORDER here is the order on screen, which is why the rows are
 * painted from this array rather than from the record. `Object.entries` order
 * is insertion order for string keys, the same order `menuBar.ts` renders its
 * categories in, so the two surfaces list the same configs the same way.
 */
function flattenConfigs(status: Status): readonly ConfigItem[] {
  const items: ConfigItem[] = [];
  for (const [category, names] of Object.entries(status.configCategories)) {
    for (const name of names) items.push({ category, name });
  }
  return items;
}

// -- styling ----------------------------------------------------------------

/**
 * The menu bar's footprint: top-left, under the bar, dropdown-sized.
 *
 * `z-index` above the bar's own 50 so it is not painted under it, and a
 * `max-height` with `overflow:auto` for the same reason the bar's lists have
 * one -- the Core category alone runs to ~175 entries.
 */
const ROOT_CSS =
  'display:none;position:fixed;top:26px;left:0;z-index:70;min-width:260px;' +
  'max-width:340px;background:rgba(28,28,30,0.98);' +
  'border:1px solid rgba(255,255,255,0.12);border-radius:4px;' +
  'box-shadow:0 6px 20px rgba(0,0,0,0.5);font:11px system-ui,sans-serif;' +
  'color:#e8e8ea;';

const TABS_CSS =
  'display:flex;border-bottom:1px solid rgba(255,255,255,0.12);';

const TAB_CSS =
  'flex:1;padding:6px 10px;text-align:center;opacity:0.5;' +
  'font:11px system-ui,sans-serif;';

/** The active pane, marked by a gold underline -- the app's "this is live" colour. */
const TAB_ACTIVE_CSS =
  'flex:1;padding:6px 10px;text-align:center;opacity:1;' +
  'font:11px system-ui,sans-serif;box-shadow:inset 0 -2px 0 #d8a24a;';

const BODY_CSS = 'max-height:300px;overflow-y:auto;padding:4px 0;';

const FOOTER_CSS =
  'padding:5px 10px;border-top:1px solid rgba(255,255,255,0.12);' +
  'opacity:0.45;font:10px system-ui,sans-serif;';

function tabHeader(label: string): HTMLElement {
  const el = document.createElement('div');
  el.textContent = label;
  el.style.cssText = TAB_CSS;
  return el;
}

/**
 * One row, highlighted or not.
 *
 * The highlight is a BACKGROUND, matching `MENU_HOVER_BG` in `menuBar.ts` --
 * the request was that the highlighted element be "previewed as if it were
 * hovered", so it should also LOOK hovered. `data-highlighted` is what `paint`
 * scrolls to; it is a hook for that query, not state.
 */
function listRow(label: string, highlighted: boolean): HTMLElement {
  const row = document.createElement('div');
  row.textContent = label;
  row.dataset['highlighted'] = String(highlighted);
  row.style.cssText =
    'padding:5px 12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;' +
    (highlighted
      ? 'background:rgba(255,255,255,0.10);border-left:2px solid #d8a24a;padding-left:10px;'
      : '');
  return row;
}

function emptyRow(text: string): HTMLElement {
  const row = document.createElement('div');
  row.textContent = text;
  row.style.cssText = 'padding:5px 12px;opacity:0.45;';
  return row;
}
