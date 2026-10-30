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
  BUMPER_LEFT,
  BUMPER_RIGHT,
  FACE_BOTTOM,
  FACE_LEFT,
  FACE_RIGHT,
  FACE_TOP,
  DPAD_DOWN,
  DPAD_LEFT,
  DPAD_RIGHT,
  DPAD_UP,
  MenuScroll,
  START,
} from './gamepadMap.ts';
import { ARCHIVE_CATEGORY } from '../config/configStore.ts';
import type { Command, Status } from '../orchestrator/commands.ts';

/** One loadable config, named the way the commands name it. */
interface ConfigItem {
  readonly category: string;
  readonly name: string;
}

/**
 * One line in the Files pane: a category header, or a config under it.
 *
 * **THE HIGHLIGHT WALKS HEADERS TOO, and that is what makes the dpad's
 * collapse/expand reachable.** A list of only entries would leave a folded
 * category with nothing to land on, so there would be no way to unfold it --
 * the fold would be one-way. Headers are therefore real rows that the
 * highlight can occupy; `accept` refuses them, because a header is not a
 * config and loading "Core" means nothing.
 *
 * `category` is on BOTH arms so `categoryAt` is one lookup rather than a
 * narrow-then-branch: folding works wherever the highlight sits.
 */
type FileRow =
  | { readonly kind: 'header'; readonly category: string; readonly count: number }
  | { readonly kind: 'entry'; readonly category: string; readonly name: string };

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
  private files: readonly FileRow[] = [];
  private checkpoints: readonly { readonly name: string; readonly key: number }[] = [];

  /**
   * Which categories are folded.
   *
   * **ARCHIVE STARTS FOLDED, matching `menuBar.ts`'s default**, and for the
   * same reason it does there: it is a large shipped category that is not what
   * someone opening this menu is usually after. The two surfaces keep separate
   * sets rather than sharing one -- they are independently navigable, and a
   * fold made with the pad should not silently rearrange the mouse menu.
   */
  private readonly collapsedCategories = new Set<string>([ARCHIVE_CATEGORY]);

  /**
   * Last frame's catalog, so a fold can rebuild the rows without a `Status`.
   *
   * `setCollapsed` runs from a button press rather than from the frame loop, so
   * it has no `Status` in hand -- and it must rebuild immediately, because it
   * then has to FIND the header it just toggled in the new row list. Keeping
   * the raw catalog is cheaper than threading a status through the input path.
   */
  private lastCategories: Readonly<Record<string, readonly string[]>> = {};

  /** Banks the right stick's fractional rows. See `MenuScroll`. */
  private readonly menuScroll = new MenuScroll();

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
    footer.textContent =
      '↑↓/R-stick scroll · ←→ fold · LB/RB pane · lower/right load · upper close';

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

    // THE BUMPERS SWITCH PANE. They cycle the grid layouts outside this menu,
    // so taking them here is the same trade the face buttons make -- and it
    // frees the dpad's horizontal axis for the categories, which is the point.
    if (downs.has(BUMPER_LEFT)) this.setPane('files');
    if (downs.has(BUMPER_RIGHT)) this.setPane('checkpoints');

    // DPAD LEFT/RIGHT COLLAPSE AND EXPAND the highlighted row's category.
    //
    // Checkpoints have no categories, so these are inert in that pane -- which
    // is honest rather than a gap: there is nothing there to fold. `categoryAt`
    // returns null and both calls no-op.
    if (downs.has(DPAD_LEFT)) this.setCollapsed(true);
    if (downs.has(DPAD_RIGHT)) this.setCollapsed(false);

    if (downs.has(DPAD_UP)) this.step(-1);
    if (downs.has(DPAD_DOWN)) this.step(1);
  }

  /**
   * One frame's right-stick deflection, as a continuous scroll.
   *
   * Separate from `handle` because it is a RATE rather than an edge: it needs
   * the frame delta, and it must be called every frame rather than only on the
   * frames a button changed. `gamepadBinding` drives both.
   *
   * **UP IS NEGATIVE ON A PAD**, so the axis is negated here for the reason the
   * camera pan negates its own -- stick-up should move the highlight UP the
   * list, which is a decreasing index.
   */
  scroll(axis: number, dt: number): void {
    if (!this.shown) return;
    const rows = this.menuScroll.step(-axis, dt);
    if (rows !== 0) this.step(rows);
  }

  /**
   * Switch pane, dropping the scroll bank with it.
   *
   * The bank has to go: a half-row of travel accumulated against a 175-entry
   * file list means nothing against a 2-entry checkpoint list, and spending it
   * after the switch would move the new pane's highlight by a row the user
   * aimed at the old one.
   */
  private setPane(pane: Pane): void {
    if (this.pane === pane) return;
    this.pane = pane;
    this.menuScroll.reset();
  }

  /**
   * Fold or unfold the category the highlight is in.
   *
   * **THE HIGHLIGHT MOVES TO THE HEADER WHEN A CATEGORY FOLDS**, and it has to:
   * the rows it was pointing at are about to leave the list entirely, so an
   * index left where it was would land on whatever slid up into that position --
   * a different config, silently previewed. Landing on the header is the one
   * position that is still meaningful after the fold, and it is also where the
   * user needs to be to unfold again.
   */
  private setCollapsed(collapsed: boolean): void {
    // **ONLY IN THE FILES PANE.** Without this the dpad would fold a category
    // in the hidden Files list while the user is looking at Checkpoints --
    // invisible at the time, and surprising when they switch back. The
    // Checkpoints pane has no categories, so there is nothing to act on there.
    if (this.pane !== 'files') return;
    const category = this.categoryAt(this.fileIndex);
    if (category === null) return;
    if (collapsed === this.collapsedCategories.has(category)) return;

    if (collapsed) this.collapsedCategories.add(category);
    else this.collapsedCategories.delete(category);

    // Rebuild against the new fold state, then put the highlight on the header
    // of the category just toggled. Done for BOTH directions so the two are
    // symmetric: expanding from a header leaves you on that header with its
    // rows now beneath you, which is where the dpad-down you are about to press
    // wants to start.
    this.files = this.visibleRows(this.lastCategories);
    const header = this.files.findIndex(
      (row) => row.kind === 'header' && row.category === category,
    );
    if (header >= 0) this.fileIndex = header;
    this.menuScroll.reset();
  }

  /**
   * The category of a file row, or null when there is none.
   *
   * Both headers and entries answer, because folding should work wherever the
   * highlight sits inside a category rather than only on its header -- walking
   * back up to the header first would be a step the dpad should not require.
   */
  private categoryAt(index: number): string | null {
    return this.files[index]?.category ?? null;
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
      const row = this.files[this.fileIndex];
      // Nothing highlighted -- an empty list, as the checkpoint pane often is.
      // Closing anyway would be a reasonable alternative; staying open is the
      // better one, since a press that cannot do what it says should not also
      // dismiss the surface the user is reading.
      if (row === undefined) return;
      // **A HEADER IS NOT A CONFIG.** Accepting on one folds it instead, which
      // is the only sensible meaning the gesture has there -- and it saves the
      // user reaching for the dpad to do what they are already pointing at.
      // Deliberately does NOT close: folding is navigation, not a choice.
      if (row.kind === 'header') {
        this.setCollapsed(!this.collapsedCategories.has(row.category));
        return;
      }
      this.filePreview.commit(`${row.category}/${row.name}`);
      this.opts.send({ kind: 'loadConfig', category: row.category, name: row.name });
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

    this.lastCategories = status.configCategories;
    this.files = this.visibleRows(status.configCategories);
    this.checkpoints = status.checkpoints;
    this.clampHighlights();
    this.paint();

    // Only the ACTIVE pane previews. Handing the inactive pane's session its
    // own highlight would apply two configs per frame, each clobbering the
    // other -- and the one you could see would not be the one that won.
    // `sync(null)` on the inactive side restores its snapshot, which is the
    // honest answer to "this pane is not showing anything".
    if (this.pane === 'files') {
      // **A HEADER PREVIEWS NOTHING, so it syncs `null` and RESTORES.** That is
      // the right behaviour rather than a limitation: walking the highlight
      // onto a category header should put the picture back to what it was, the
      // same way moving the mouse off every row does. A header that kept the
      // previous row's preview applied would misreport which config is live.
      const row = this.files[this.fileIndex];
      this.filePreview.sync(row !== undefined && row.kind === 'entry' ? row : null);
      this.checkpointPreview.sync(null);
    } else {
      this.filePreview.sync(null);
      this.checkpointPreview.sync(this.checkpoints[this.checkpointIndex]?.key ?? null);
    }
  }

  /**
   * The catalog as the flat row list the highlight indexes over.
   *
   * **A FOLDED CATEGORY CONTRIBUTES ITS HEADER AND NOTHING ELSE**, which is
   * what makes folding worth anything here: the hidden rows are absent from the
   * array, so the dpad and the stick skip the whole category in one step rather
   * than walking 175 invisible entries. Rendering them `display:none` -- which
   * is how `menuBar.ts` folds, correctly, because its highlight is the mouse
   * cursor -- would leave them in the index space and make the fold cosmetic.
   *
   * `Object.entries` is insertion order for string keys, the same order
   * `menuBar.ts` renders in, so both surfaces list categories identically.
   */
  private visibleRows(
    categories: Readonly<Record<string, readonly string[]>>,
  ): readonly FileRow[] {
    const rows: FileRow[] = [];
    for (const [category, names] of Object.entries(categories)) {
      rows.push({ kind: 'header', category, count: names.length });
      if (this.collapsedCategories.has(category)) continue;
      for (const name of names) rows.push({ kind: 'entry', category, name });
    }
    return rows;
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
    if (this.files.length === 0) {
      this.fileIndex = -1;
    } else if (this.fileIndex < 0) {
      // **ENTERS ON THE FIRST LOADABLE ENTRY, NOT ON ROW 0.** Row 0 is always a
      // category header now, so clamping to it would open the menu previewing
      // nothing and make the first dpad-down the price of seeing anything at
      // all. Falls back to 0 when every category is folded, which is the only
      // state with no entry to land on -- and there the header is the right
      // place to be, since unfolding is the only thing left to do.
      const first = this.files.findIndex((row) => row.kind === 'entry');
      this.fileIndex = first >= 0 ? first : 0;
    } else {
      this.fileIndex = Math.min(this.fileIndex, this.files.length - 1);
    }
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
      this.files.forEach((row, index) => {
        const highlighted = index === this.fileIndex;
        if (row.kind === 'header') {
          // `▸`/`▾` rather than a rotated glyph, matching `menuBar.ts`: the
          // arrow IS the affordance, and it has to read at 10px where a CSS
          // transform on a triangle does not.
          const collapsed = this.collapsedCategories.has(row.category);
          body.append(
            categoryRow(
              `${collapsed ? '▸' : '▾'} ${row.category} (${String(row.count)})`,
              highlighted,
            ),
          );
        } else {
          // INDENTED, so an entry reads as belonging to the header above it.
          // The category is no longer in the label -- the header says it, and
          // repeating it on every row was noise that also cost the width the
          // name needs.
          body.append(listRow(row.name, highlighted, true));
        }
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

// -- row building -----------------------------------------------------------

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
function listRow(label: string, highlighted: boolean, indent = false): HTMLElement {
  const row = document.createElement('div');
  row.textContent = label;
  row.dataset['highlighted'] = String(highlighted);
  // The highlight's 2px bar eats into the padding rather than adding to it, so
  // a highlighted row does not shift its text sideways as the highlight passes.
  const pad = indent ? 24 : 12;
  row.style.cssText =
    `padding:5px 12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;` +
    `padding-left:${String(highlighted ? pad - 2 : pad)}px;` +
    (highlighted
      ? 'background:rgba(255,255,255,0.10);border-left:2px solid #d8a24a;'
      : '');
  return row;
}

/**
 * A category header row.
 *
 * Styled like `menuBar.ts`'s category headers -- small, uppercase, dimmed --
 * so the two surfaces read as showing the same catalog. It still takes the
 * highlight, which is why it also carries the gold bar: a header the pad is
 * sitting on has to look occupied, or collapse/expand appears to act on
 * nothing.
 */
function categoryRow(label: string, highlighted: boolean): HTMLElement {
  const row = document.createElement('div');
  row.textContent = label;
  row.dataset['highlighted'] = String(highlighted);
  row.style.cssText =
    'padding:4px 12px;font-size:10px;text-transform:uppercase;' +
    'letter-spacing:0.5px;white-space:nowrap;' +
    `padding-left:${String(highlighted ? 10 : 12)}px;` +
    (highlighted
      ? 'background:rgba(255,255,255,0.10);border-left:2px solid #d8a24a;opacity:0.9;'
      : 'opacity:0.5;');
  return row;
}

function emptyRow(text: string): HTMLElement {
  const row = document.createElement('div');
  row.textContent = text;
  row.style.cssText = 'padding:5px 12px;opacity:0.45;';
  return row;
}
