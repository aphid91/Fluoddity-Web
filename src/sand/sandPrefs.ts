/**
 * The settings window: Preferences, Config, Dev and UI leftovers, as tabs.
 *
 * ## Why this reads `settingsSpec.ts` rather than listing controls
 *
 * Every tunable in the app is declared once in that registry with its bounds,
 * kind and help text, and each is tagged `CONFIG`, `WORLD` or `PREFS`. Both the
 * Preferences and the Config tab are FILTERS over that data rather than second
 * lists that could drift from the studio's -- adding a setting upstream makes it
 * appear here automatically, which is the whole point of the registry.
 *
 * What is NOT reused is `ui/controls.ts`. Its `addControl` takes the studio's
 * `Status` object and issues its `Command` union -- an interface wired to a
 * 3,700-line orchestrator this modality does not have. Binding Tweakpane
 * straight to a mutable mirror is a fraction of the coupling for the same
 * result, and the registry still supplies the bounds and labels that matter.
 *
 * ## The Config tab rebuilds; the others do not
 *
 * Preferences and Dev bind to objects that outlive the window. The Config tab
 * binds to WHICHEVER PALETTE SQUARE IS SELECTED, so it is torn down and rebuilt
 * whenever the selection changes or a square is loaded into. `syncConfig()` is
 * what the frame loop calls to notice that.
 */

import { Pane } from 'tweakpane';
import type { FolderApi, TabPageApi } from 'tweakpane';

import { type Preferences, requiresRestart } from '../prefs/preferences.ts';
// SAND'S OWN RECORD, never the studio's -- see `sandPreferences.ts`.
import { saveSandPreferences as savePreferences } from './sandPreferences.ts';
import {
  BOOL,
  CHOICE,
  COLOR,
  CONFIG,
  INPUT,
  INT,
  PREFS,
  SETTINGS,
  type Setting,
  WORLD,
  outsideMinMagnitude,
} from '../ui/settingsSpec.ts';
import { DRIFTS } from '../light/lightDrift.ts';
import { type LightPresetControl, addLightPresets } from '../ui/lightPresetControl.ts';
import type { SimulationConfig, WorldSettings } from '../particleSystem/config.ts';
import {
  ASSIGNABLE_WORLDS,
  MASTER_SLOT,
  MIN_VISIBLE_COUNT,
  type Palette,
  SLOT_COUNT,
  keyLabel,
} from './palette.ts';
import { type SandTheme, THEMES, themeById } from './theme.ts';
import {
  type SandTool,
  TOOL_LABELS,
  isImplemented,
  usesStrength,
} from './tool.ts';
import {
  COLOR_MODES,
  COLOR_MODE_LABELS,
  type ColorMode,
  DEFAULT_COLOR_MODE,
  asColorMode,
} from './colorMode.ts';
import type { CameraMode } from '../camera/cameraState.ts';
import type { Webcam } from '../webcam/webcam.ts';
import {
  type CameraControlsHandle,
  buildCameraControls,
} from '../ui/sections/cameraSection.ts';
import { BUILTIN_PREFIX, isReservedWorldName } from '../worlds/worldRef.ts';
import {
  type SwatchColor,
  swatchColorFromCss,
  swatchColorToCss,
} from './swatchColor.ts';

/** Fields a sand world has no use for, and why. */
/** The tools sand can arm, rail or not, for the strength rows. */
const STRENGTH_TOOLS: readonly SandTool[] = ['brush', 'erase', 'shove', 'walls'];

const HIDDEN_PREFS: ReadonlySet<string> = new Set([
  // Studio interactions this modality does not have: there is no selection
  // tool, so neither of these has anything to act on.
  'resetOnBehaviorChange',
  'oneClickSelection',
  // Archive/recording diagnostics, which belong to the studio's export path.
  'strongLogging',
  // The studio's own panel affordances.
  'showPhysicsSlider',
  // The pad bindings are the studio's: every one of them reaches for a studio
  // control (cohorts, Mutation Scale, the config menu) that sand does not have,
  // so `main.ts` builds the holder only for the studio and a switch here would
  // turn on nothing.
  'gamepadEnabled',
  // Motion blur is deliberately off here -- a sand world is being drawn on, and
  // the brush wants the sharpest read of where particles are.
  'motionBlurSamples',
  // The touch layout is the studio panel's, not this one's.
  'mobileMode',
  // The world's shape follows the screen here (`main.ts`), so a stored aspect
  // has nothing to govern -- and writing one would change the studio's.
  'canvasAspect',
]);

/** Where a setting means something different here than in the studio. */
const SAND_LABELS: Readonly<Record<string, string>> = {
  worldSize: 'Target world size',
};
const SAND_HELP: Readonly<Record<string, string>> = {
  worldSize:
    'The world size sand builds at. A loaded world whose scene needs more room ' +
    'may grow the world past this, up to 2.5x. Separate from the studio’s.',
};

/**
 * Preferences sand shows that the registry does not carry.
 *
 * The studio draws these in its Drawing section (`drawingSection.ts`), which
 * is not the registry's shape, so the filter in `buildPrefs` never sees them.
 * Sand's record has its own value regardless -- this is only the control.
 */
/** Whether this window is open. Missing -- a new visitor -- means folded. */
export const PANE_EXPANDED_STORAGE_KEY = 'fluoddity.sand.paneExpanded';

function loadPaneExpanded(): boolean {
  try {
    return localStorage.getItem(PANE_EXPANDED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function savePaneExpanded(expanded: boolean): void {
  try {
    localStorage.setItem(PANE_EXPANDED_STORAGE_KEY, String(expanded));
  } catch {
    // A denied store: the window still folds, it just forgets.
  }
}

const SAND_EXTRA_PREFS: readonly {
  readonly field: keyof Preferences;
  readonly group: string;
  readonly label: string;
  readonly params: Record<string, unknown>;
  readonly help: string;
}[] = [
  {
    field: 'fieldOpacity',
    group: 'Display',
    label: 'Field Opacity',
    params: { min: 0.0, max: 1.0 },
    help:
      'How brightly the painted walls (and painted trails) are drawn on screen. ' +
      '0 hides them. A world may state its own.',
  },
];

export interface SandPrefsCallbacks {
  onChange(prefs: Preferences): void;
  onRestartRequired(prefs: Preferences): void;
  /** A config or world setting on the selected square changed. */
  onConfigEdit(slot: number, config: SimulationConfig, world: WorldSettings): void;
  /** Save As on the Config tab. */
  onSaveConfig(slot: number, name: string): void;
  /** Max Particles was committed. Rebuilds the entity buffer. */
  onMaxParticles(count: number): void;
  /** The Dev tab's Compact Now button. Stalls the pipeline; see the button. */
  onCompactNow(): void;
  /** The Dev tab's compaction kill switch. */
  onCompactionPaused(paused: boolean): void;
  /** The Dev tab's automatic-compaction switch. */
  onAutoCompact(enabled: boolean): void;
  /** The Dev tab's Audit pool button. Diagnostic; stalls the pipeline. */
  onAuditPool(): void;
  /**
   * The Dev tab's View button: flip between the particle camera and the trail
   * map. Returns the mode now showing, for the button's label.
   */
  onToggleView(): CameraMode;
  /** The Dev tab's "Export settings as defaults" button. */
  onExportSettings(): void;
  /** "Restore preference defaults", top of the Prefs tab. Asking first is the callee's. */
  onRestorePreferenceDefaults(): void;
  /** The Dev tab's "audit after every sweep" switch. */
  onAuditAfterSweep(enabled: boolean): void;
  /** A UI comp was chosen from the Dev tab's dropdown. */
  onTheme(theme: SandTheme): void;
  /** The swatch-count slider moved. Display only -- see `palette.ts`. */
  onVisibleCount(count: number): void;
  /** The colour-mode dropdown. A display choice; takes effect next frame. */
  onColorMode(mode: ColorMode): void;
  /** The selected swatch's colour picker moved. */
  onSwatchColor(slot: number, color: SwatchColor): void;
  /** "Confirm reset", on the UI leftovers tab. */
  onConfirmReset(on: boolean): void;
  /** A tool's strength, on the UI leftovers tab. */
  onStrength(tool: SandTool, value: number): void;

  // --- worlds. Dev-only: this is the level editor half of the app ----------

  /** "Save world as…" -- the name has been collected and confirmed. */
  onSaveWorld(name: string): void;
  /** "Load world" -- open the library modal. */
  onOpenWorldLibrary(): void;
  /**
   * One of the world buttons was pointed at a different world.
   *
   * `ref` is a `worldRef.ts` string, '' for None (deliberately empty), or null
   * for Default -- follow the world pack.
   */
  onAssignWorld(index: number, ref: string | null): void;
  /** "Export world setup": the world pack, as a zip. */
  onExportWorldSetup(): void;
  /** "Capture world swatch icon": drag a circle to picture the current world. */
  onCaptureWorldIcon(): void;
}

/** The dropdown value meaning "this button is unassigned". */
export const NO_WORLD = '';
/** The dropdown value meaning "follow the world pack" -- null in the session. */
const FOLLOW_PACK = '\u0001pack';

/** What the world dropdowns may offer. */
export interface WorldChoices {
  /** The pack's worlds, as references and labels. */
  readonly builtins: readonly { readonly ref: string; readonly label: string }[];
  /** The author's saved worlds, by name. */
  readonly library: readonly string[];
  /** Per button, the label of the pack's own assignment, or '' for none. */
  readonly packDefaults: readonly string[];
}

export class SandPrefs {
  private readonly pane: Pane;
  private readonly palette: Palette;
  private readonly callbacks: SandPrefsCallbacks;

  private readonly prefValues: Record<string, unknown>;
  private committed: Preferences;
  private lightPresets: LightPresetControl | null = null;

  private readonly configPage: TabPageApi;
  /** Rebuilt per selection. Bound to a copy of the selected square's config. */
  private configValues: Record<string, unknown> = {};
  /** Which square the Config tab is currently showing. -1 when empty. */
  private shownSlot = -1;
  /** Bumped when a square's contents are replaced, to force a rebuild. */
  private shownGeneration = -1;

  private readonly devValues: Record<string, number | string>;
  /** The last committed Max Particles, for reverting a bad entry. */
  private committedMaxParticles: number;

  /**
   * The Colour folder's mirror: the mode, and the SELECTED swatch's colour.
   *
   * `swatch` is a hex string because Tweakpane's colour view speaks hex; the
   * model stores hue and saturation and `swatchColor.ts` converts. Seeded in
   * the constructor and kept pointed at the selection by `syncSwatchColor`.
   */
  private readonly colorValues: Record<string, string> = {
    mode: DEFAULT_COLOR_MODE,
    swatch: '#ffffff',
  };
  private colorFolder: FolderApi | null = null;
  /**
   * The picker blade, kept so its label can follow the selection.
   *
   * Typed from `addBinding`'s own return rather than named outright: Tweakpane
   * exports several binding interfaces and the one this method produces is not
   * assignable to the obvious `InputBindingApi`. Deriving it means the field
   * cannot disagree with the call that fills it.
   */
  private colorBlade: ReturnType<FolderApi['addBinding']> | null = null;
  /** Which swatch the picker is pointed at, so `syncSwatchColor` can notice. */
  private shownColorSlot = -1;

  /**
   * The compaction readouts, as STRINGS.
   *
   * Tweakpane's monitor bindings show a number as a graph or a slider; these are
   * bound as text so they read as a diagnostic rather than as something to drag.
   * Written by `setCompactionStats` once per frame and never by the user.
   *
   * THE THREE SWITCHES ARE SEEDED FROM THE SESSION in the constructor, not
   * here. They are persisted now (see `SandSession`), and a panel built showing
   * `false` while the orchestrator ran with the restored value would be a
   * checkbox that lies until the user touches something else.
   */
  private readonly poolValues: Record<string, string | boolean> = {
    live: '—',
    mark: '—',
    occupancy: '—',
    sweep: 'idle',
    autoCompact: false,
    compactionPaused: false,
    auditAfterSweep: false,
  };
  /** Refreshed per frame, but only when a displayed value actually moved. */
  private poolFolder: FolderApi | null = null;

  /**
   * The four world buttons' assignments, mirrored for Tweakpane to bind.
   *
   * Rebuilt into the dropdowns by `refreshWorlds`, because Tweakpane takes its
   * `options` at bind time and a saved world added later would otherwise not
   * appear until a reload.
   */
  private readonly worldValues: Record<string, string> = {};
  /** The world dropdown blades, kept so they can be rebuilt on a save. */
  private worldFolder: FolderApi | null = null;
  private worldBlades: { dispose(): void }[] = [];
  private worldChoices: WorldChoices;

  /**
   * The Camera tab's controls, or null where there is no camera. The SAME
   * builder as the studio's Camera Controls tab (`ui/sections/cameraSection.ts`),
   * pointed at sand's own `Webcam` and so at sand's own saved setup.
   */
  private cameraControls: CameraControlsHandle | null = null;

  constructor(
    prefs: Preferences,
    palette: Palette,
    maxParticles: number,
    initial: {
      theme: string;
      visibleCount: number;
      /** The button assignments, restored from the session. */
      worlds: readonly (string | null)[];
      /** What the world dropdowns offer. */
      worldChoices: WorldChoices;
      /** The compaction switches, restored from the session. */
      autoCompact: boolean;
      compactionPaused: boolean;
      auditAfterSweep: boolean;
      /** The colour mode, restored from the session. */
      colorMode: ColorMode;
      /** Each tool's strength, restored from the session. */
      strengths: Readonly<Record<SandTool, number>>;
      /** Whether Reset asks first, restored from the session. */
      confirmReset: boolean;
      /**
       * The camera, for a Camera tab. Null builds none. It belongs to
       * `main.ts`, not to this window: disposing the window leaves it running.
       */
      webcam: Webcam | null;
    },
    callbacks: SandPrefsCallbacks,
  ) {
    this.committed = prefs;
    this.committedMaxParticles = maxParticles;
    this.devValues = {
      maxParticles,
      theme: initial.theme,
      visibleCount: initial.visibleCount,
    };
    // BEFORE `buildPool`, which binds the checkboxes to these keys -- Tweakpane
    // reads the bound value at bind time, so seeding afterwards would build the
    // panel showing `false` and only correct itself on the next refresh.
    this.poolValues['autoCompact'] = initial.autoCompact;
    this.poolValues['compactionPaused'] = initial.compactionPaused;
    this.poolValues['auditAfterSweep'] = initial.auditAfterSweep;
    // Likewise before `buildColor` binds the dropdown to it.
    this.colorValues['mode'] = initial.colorMode;
    this.palette = palette;
    this.callbacks = callbacks;
    this.prefValues = { ...prefs } as Record<string, unknown>;
    this.worldChoices = initial.worldChoices;
    this.setWorldValues(initial.worlds);

    // FOLDED FOR A NEW VISITOR: this window is the author's workbench, not the
    // player's controls. Whoever opens it keeps it open across reloads.
    this.pane = new Pane({ title: 'Fluoddity Sand', expanded: loadPaneExpanded() });
    this.pane.on('fold', (ev) => savePaneExpanded(ev.expanded));
    const host = this.pane.element.parentElement;
    if (host !== null) {
      host.style.position = 'fixed';
      host.style.top = '8px';
      host.style.right = '8px';
      host.style.width = '280px';
      host.style.maxHeight = 'calc(100vh - 16px)';
      host.style.overflowY = 'auto';
      host.style.zIndex = '5';
    }

    const tabs = this.pane.addTab({
      pages: [
        { title: 'Prefs' },
        { title: 'Config' },
        { title: 'Dev' },
        { title: 'UI leftovers' },
        // LAST, so the four existing tabs keep their places.
        ...(initial.webcam !== null ? [{ title: 'Camera' }] : []),
      ],
    });
    const [prefsPage, configPage, devPage, leftoversPage, cameraPage] = tabs.pages;
    if (
      prefsPage === undefined ||
      configPage === undefined ||
      devPage === undefined ||
      leftoversPage === undefined
    ) {
      throw new Error('Tweakpane did not build the expected four pages.');
    }
    this.configPage = configPage;

    this.buildPrefs(prefsPage);
    this.buildDev(devPage);
    this.buildLeftovers(leftoversPage, initial.strengths, initial.confirmReset);
    if (cameraPage !== undefined && initial.webcam !== null) {
      // Sand's help idiom is the native `title` tooltip, as everywhere else in
      // this window.
      this.cameraControls = buildCameraControls(
        cameraPage,
        initial.webcam,
        (element, title, body) => {
          element.title = `${title}

${body}`;
        },
      );
    }
    this.syncConfig();
  }

  /**
   * Keep the Camera tab current: the Start/Stop label, the status line, and
   * the preview's shape. Called once per frame, beside `syncConfig`. Cheap --
   * it only writes to Tweakpane when a value actually moved.
   */
  syncCamera(): void {
    this.cameraControls?.refresh();
  }

  // -------------------------------------------------------------------------
  // UI leftovers
  // -------------------------------------------------------------------------

  /**
   * Controls the old rail and tray had that the layout-bench UI does not.
   *
   * Per-tool STRENGTH is one: it was a number-drag under the size buttons,
   * and each tool keeps its own. Only the tools that have a strength and are
   * built get a row -- Erase is a hard-radius kill with nothing to scale (see
   * `usesStrength`).
   *
   * Confirm Reset is the other: whether Reset asks before restoring.
   */
  private buildLeftovers(
    page: TabPageApi,
    strengths: Readonly<Record<SandTool, number>>,
    confirmReset: boolean,
  ): void {
    const confirm = { confirmReset };
    const confirmBlade = page.addBinding(confirm, 'confirmReset', { label: 'Confirm reset' });
    confirmBlade.element.title =
      'Ask before Reset (the button, or R) puts the initial conditions back. ' +
      'Off resets at once.';
    confirmBlade.on('change', () => this.callbacks.onConfirmReset(confirm.confirmReset));

    const values: Record<string, number> = {};
    // NOT `TOOLS`: that is the rail, and Walls -- reached through its swatch
    // now -- still has a strength of its own.
    for (const tool of STRENGTH_TOOLS) {
      if (!usesStrength(tool) || !isImplemented(tool)) continue;
      values[tool] = strengths[tool];
      const blade = page.addBinding(values, tool, {
        label: `${TOOL_LABELS[tool]} strength`,
        min: 0.01,
        step: 0.01,
      });
      blade.element.title = `${TOOL_LABELS[tool]}'s strength. Each tool keeps its own.`;
      blade.on('change', () => {
        const value = Number(values[tool]);
        if (Number.isFinite(value) && value > 0) this.callbacks.onStrength(tool, value);
      });
    }
  }

  // -------------------------------------------------------------------------
  // Preferences
  // -------------------------------------------------------------------------

  private buildPrefs(page: TabPageApi): void {
    // FIRST ON THE TAB. The worlds' counterpart is under the World menu's
    // swatches; between them they are a new visitor's start (`main.ts`).
    const restore = page.addButton({ title: 'Restore preference defaults' });
    restore.element.title =
      'Put every preference and setting back to the defaults: this window, ' +
      'the look, brush sizes and strengths, the camera. The world buttons, ' +
      'Custom’s swatches, saved worlds and saved configs are kept. Asks first.';
    restore.on('click', () => this.callbacks.onRestorePreferenceDefaults());

    const folders = new Map<string, FolderApi>();
    for (const setting of SETTINGS) {
      if (setting.source !== PREFS) continue;
      if (HIDDEN_PREFS.has(setting.field)) continue;

      let folder = folders.get(setting.group);
      if (folder === undefined) {
        folder = page.addFolder({ title: setting.group });
        folders.set(setting.group, folder);
        if (setting.group === 'Light') this.buildLightPresets(folder);
      }
      this.bindPref(
        folder,
        setting.field,
        { ...paramsFor(setting), label: SAND_LABELS[setting.field] ?? setting.label },
        SAND_HELP[setting.field] ?? setting.help,
        // World Size and Canvas Aspect reallocate the world, so they commit on
        // the END of a gesture rather than continuously -- `INPUT` is the
        // registry's marker for exactly that, per its "disruptive settings are
        // typed inputs".
        setting.kind === INPUT,
      );
    }
    for (const extra of SAND_EXTRA_PREFS) {
      let folder = folders.get(extra.group);
      if (folder === undefined) {
        folder = page.addFolder({ title: extra.group });
        folders.set(extra.group, folder);
      }
      this.bindPref(folder, extra.field, { ...extra.params, label: extra.label }, extra.help, false);
    }
  }

  private buildLightPresets(folder: FolderApi): void {
    this.lightPresets = addLightPresets(folder, {
      editable: true,
      apply: (settings) => {
        const next: Preferences = { ...this.committed, ...settings };
        savePreferences(next);
        // Redraws the sliders, which are bound to the mirror and not to this.
        this.adoptPreferences(next);
        this.callbacks.onChange(next);
      },
      help: (element, _title, body) => {
        element.title = body;
      },
    });
    this.lightPresets.refresh(this.prefValues);
  }

  /** Each preference's own blade, for `follow`. */
  private readonly prefBlades = new Map<string, { refresh(): void }>();
  private following = false;

  /**
   * Adopt a preference that moves by itself. Every frame, so only its own blade is
   * redrawn: `adoptPreferences` does the whole pane.
   */
  follow(prefs: Preferences): void {
    const before = this.committed;
    this.committed = prefs;
    this.following = true;
    for (const { moves } of DRIFTS) {
      if (before[moves] === prefs[moves]) continue;
      this.prefValues[moves] = prefs[moves];
      this.prefBlades.get(moves)?.refresh();
    }
    this.following = false;
    this.lightPresets?.refresh(this.prefValues);
  }

  private bindPref(
    folder: FolderApi,
    field: string,
    params: Record<string, unknown>,
    help: string,
    disruptive: boolean,
  ): void {
    const blade = folder.addBinding(this.prefValues, field, params);
    blade.element.title = help;
    blade.element.dataset['setting'] = `prefs.${field}`;
    this.prefBlades.set(field, blade);

    blade.on('change', (ev) => {
      if (this.following) return;
      if (disruptive && !ev.last) return;
      const next = {
        ...this.committed,
        [field]: this.prefValues[field],
      } as Preferences;
      const restart = requiresRestart(next, this.committed);
      this.committed = next;
      this.lightPresets?.refresh(this.prefValues);
      savePreferences(next);
      if (restart) this.callbacks.onRestartRequired(next);
      else this.callbacks.onChange(next);
    });
  }

  // -------------------------------------------------------------------------
  // Dev
  // -------------------------------------------------------------------------

  /**
   * The Dev tab.
   *
   * Brush Rate moved OUT of here and became the Weight number-drag beside the
   * size buttons, where it belongs -- it is a brush property, and it now drives
   * shove strength and draw power as well as spawn density.
   */
  private buildDev(page: TabPageApi): void {
    // FIRST ON THE TAB: the shipped-defaults workflow. See `sandDefaults.ts`.
    const exportButton = page.addButton({ title: 'Export settings as defaults' });
    exportButton.element.title =
      'Download every sand setting as sandDefaults.json. Put it at ' +
      'src/sand/sandDefaults.json and commit it, and new visitors start with ' +
      'these settings. Returning visitors keep their own.';
    exportButton.on('click', () => this.callbacks.onExportSettings());

    // THE UI LOOK -- see `theme.ts`. Each is a token swap over the same layout.
    const themeBlade = page.addBinding(this.devValues, 'theme', {
      label: 'UI style',
      options: Object.fromEntries(THEMES.map((t) => [t.label, t.id])),
    });
    themeBlade.element.title = THEMES.map((t) => `${t.label}: ${t.note}`).join('\n');
    themeBlade.on('change', () => {
      this.callbacks.onTheme(themeById(String(this.devValues['theme'])));
    });

    // SWATCH COUNT. A slider, unlike Max Particles, because it is genuinely
    // free: capacity is a fixed `SLOT_COUNT` and this only changes how many
    // buttons are DRAWN. Nothing reallocates and no particle is repointed --
    // see the header of `palette.ts` on why the array itself cannot follow it.
    const countBlade = page.addBinding(this.devValues, 'visibleCount', {
      label: 'Swatches',
      min: MIN_VISIBLE_COUNT,
      max: SLOT_COUNT,
      step: 1,
    });
    countBlade.element.title =
      `How many swatch buttons the tray shows, ${MIN_VISIBLE_COUNT}-${SLOT_COUNT}. ` +
      'Display only: configs in hidden slots keep running and keep their ' +
      'particles. Lowering this does not delete anything.';
    countBlade.on('change', () => {
      this.callbacks.onVisibleCount(Number(this.devValues['visibleCount']));
    });

    // MAX PARTICLES: a typed field, not a slider, for exactly the reason
    // `Preferences.requiresRestart` makes World Size one -- it reallocates every
    // per-entity GPU buffer, so a slider would rebuild the world on every frame
    // of a drag. Nothing happens until the value is committed.
    const blade = page.addBinding(this.devValues, 'maxParticles', {
      label: 'Max Particles',
      // A plain number field. `format` keeps it from rendering in exponential
      // notation at the top of the range, which is unreadable and uneditable.
      format: (v: number) => String(Math.round(v)),
    });
    blade.element.title =
      'Overrides the world-size-derived particle cap. Applied on Enter: the ' +
      'entity buffer is rebuilt and live particles are carried across, ' +
      'truncated if the new buffer is smaller.';

    blade.on('change', (ev) => {
      // `ev.last` is the end of the gesture -- for a text field, the commit.
      // Acting on every keystroke would reallocate the world per character.
      if (!ev.last) return;
      const requested = Math.round(Number(this.devValues.maxParticles));
      if (!Number.isFinite(requested) || requested < 1) {
        // Put the field back rather than acting on nonsense.
        this.devValues.maxParticles = this.committedMaxParticles;
        this.pane.refresh();
        return;
      }
      if (requested === this.committedMaxParticles) return;
      this.committedMaxParticles = requested;
      this.callbacks.onMaxParticles(requested);
    });

    // THE VIEW: particles, light or the trail map. The last is a debugging view
    // -- it is how a restored trail map is checked -- so the choice is neither
    // persisted nor exported, and the button says which one is up so it cannot
    // be left on unnoticed.
    const viewLabel = (mode: CameraMode): string =>
      ({ trail: 'View: Trail map', particles: 'View: Particles', light: 'View: Light' })[mode];
    const viewButton = page.addButton({ title: viewLabel('particles') });
    viewButton.element.title =
      'Switch between particles, particles lit by each other, and the trail map. ' +
      'The last is useful for checking that a world’s trails were restored. ' +
      'Not saved.';
    viewButton.on('click', () => {
      viewButton.title = viewLabel(this.callbacks.onToggleView());
    });

    this.buildColor(page);
    this.buildWorlds(page);
    this.buildPool(page);
  }

  /**
   * The Colour folder: which mode, and the selected swatch's colour.
   *
   * ## Why the picker follows the SELECTION rather than listing forty
   *
   * Forty colour inputs would be forty blades in a 280px panel, and thirty-nine
   * of them describe a swatch the user is not looking at. The tray is already
   * the place a swatch is chosen -- and it is one click away -- so the picker
   * edits whichever one is selected and the tray tints itself to show the
   * result. That makes colouring a palette the same gesture as filling it:
   * click the swatch, set the thing.
   *
   * The label names the slot so the picker cannot be mistaken for a global.
   */
  private buildColor(page: TabPageApi): void {
    const folder = page.addFolder({ title: 'Colour', expanded: true });
    this.colorFolder = folder;

    const modeBlade = folder.addBinding(this.colorValues, 'mode', {
      label: 'Colour by',
      options: Object.fromEntries(
        COLOR_MODES.map((m) => [COLOR_MODE_LABELS[m], m]),
      ),
    });
    modeBlade.element.title =
      'How each particle is coloured.\n' +
      'Behavior: hue from the rule’s own output — the original look.\n' +
      'Cohort: hue by sub-population, for telling one config’s cohorts apart.\n' +
      'Swatch: the colour set below, for telling MATERIALS apart.\n' +
      '\n' +
      'Behavior and Cohort read each config’s own Color Sensitivity and Color ' +
      'Offset (Config tab) as hue = Sensitivity × signal + Offset. Swatch uses ' +
      'neither — its colour was chosen outright, below.\n' +
      '\n' +
      'A display choice: it applies immediately, including while paused.';
    modeBlade.on('change', () => {
      this.callbacks.onColorMode(asColorMode(this.colorValues['mode']));
    });

    // THE PICKER. `<input type="color">` under the hood, which is why the model
    // speaks hex here and hue/saturation everywhere else -- see `swatchColor.ts`.
    const colorBlade = folder.addBinding(this.colorValues, 'swatch', {
      label: 'Swatch colour',
      view: 'color',
    });
    this.colorBlade = colorBlade;
    colorBlade.element.title =
      'The colour particles painted from the SELECTED swatch render in, under ' +
      'Colour by: Swatch. Saved with the world. Value is ignored — brightness ' +
      'belongs to the frame, not to one material — so a dark pick returns its ' +
      'hue and saturation at full value.';
    colorBlade.on('change', () => {
      const parsed = swatchColorFromCss(String(this.colorValues['swatch']));
      if (parsed === null) return;
      // A GREY PICK KEEPS THE STORED HUE. Every hue is equally correct at zero
      // saturation, so resetting it to red would make the hue jump the moment
      // the user dragged saturation to zero and then back up.
      const current = this.palette.colorOf(this.palette.selected);
      const color =
        parsed.saturation === 0 ? { hue: current.hue, saturation: 0 } : parsed;
      this.callbacks.onSwatchColor(this.palette.selected, color);
    });
  }

  /**
   * Point the picker at the selected swatch, and relabel it.
   *
   * Called from `syncConfig`, which already runs per frame and already knows
   * when the selection moved -- so this costs a comparison in the common case.
   *
   * NOT WHILE THE PICKER IS OPEN: Tweakpane's colour input is a popup, and
   * rewriting its bound value mid-drag would fight the user's pointer. The
   * selection cannot change while it is open anyway (the tray is behind it),
   * but the guard makes that a fact rather than a coincidence.
   */
  private syncSwatchColor(): void {
    const slot = this.palette.selected;
    const css = swatchColorToCss(this.palette.colorOf(slot));
    if (css === this.colorValues['swatch'] && slot === this.shownColorSlot) return;
    this.shownColorSlot = slot;
    this.colorValues['swatch'] = css;
    // NAMED FOR THE SLOT, so the picker cannot be mistaken for a global
    // setting. Through the blade's own `label`, not by rewriting the DOM:
    // Tweakpane's internal class names are not ours to depend on.
    const key = keyLabel(slot);
    const blade = this.colorBlade;
    if (blade !== null) {
      blade.label = `Swatch ${key === '' ? `#${slot + 1}` : key}`;
    }
    this.colorFolder?.refresh();
  }

  /**
   * Hide the panel, or show it again. For a capture: the panel floats over the
   * canvas and would hide part of what is being pictured.
   */
  setHidden(hidden: boolean): void {
    const host = this.pane.element.parentElement;
    if (host !== null) host.style.visibility = hidden ? 'hidden' : '';
  }

  /**
   * Adopt a colour mode set from outside the panel -- a world load.
   *
   * The same second-writer problem `adoptPreferences` solves: the dropdown
   * binds to a mirror, so a world that set the mode would leave the panel
   * showing the old one until the next touch.
   */
  adoptColorMode(mode: ColorMode): void {
    this.colorValues['mode'] = mode;
    this.colorFolder?.refresh();
  }

  /**
   * The Worlds folder: save one, load one, and point the four buttons at them.
   *
   * ## This is the level editor, and it is dev-only on purpose
   *
   * The shipping app offers six world buttons and nothing else. Everything here
   * is the other half: the tools for AUTHORING what those buttons load. Saving a
   * world, browsing the library, deleting from it, and deciding which save each
   * button points at are all acts a player never performs.
   *
   * Placed above the particle pool because it is the reason to open this tab,
   * where the pool readouts are consulted when something is slow.
   */
  private buildWorlds(page: TabPageApi): void {
    const folder = page.addFolder({ title: 'Worlds', expanded: true });
    this.worldFolder = folder;

    const save = folder.addButton({ title: 'Save world as…' });
    save.element.title =
      'Save the palette, the preferences and the current initial conditions ' +
      'as a named world. Saving over an existing name asks first.';
    save.on('click', () => this.promptSaveWorld());

    const load = folder.addButton({ title: 'Load world' });
    load.element.title =
      'Open the world library. Loading one replaces the palette, the ' +
      'preferences and the initial conditions — it is how a world is edited. ' +
      'Worlds are deleted from here too.';
    load.on('click', () => this.callbacks.onOpenWorldLibrary());

    const exportSetup = folder.addButton({ title: 'Export world setup' });
    exportSetup.element.title =
      'Download the world buttons, the worlds they load and Custom’s ' +
      'swatches as a world pack. Empty public/worlds/default/, unzip it there ' +
      'and commit, and new visitors start with this setup.';
    exportSetup.on('click', () => this.callbacks.onExportWorldSetup());

    const icon = folder.addButton({ title: 'Capture world swatch icon' });
    icon.element.title =
      'Drag a circle on the canvas to picture the current world in the World ' +
      'menu. Esc, or a tap, clears it back to the stand-in. Like a palette ' +
      'edit, it is kept by saving the world.';
    icon.on('click', () => this.callbacks.onCaptureWorldIcon());

    this.buildWorldSlots(folder);
  }

  /**
   * The four "which save does button N load" dropdowns.
   *
   * ## Rebuilt rather than refreshed, and why that is not a smell
   *
   * Tweakpane fixes a binding's `options` when the blade is created, so a world
   * saved after this folder was built would not appear in the list. The blades
   * are therefore disposed and recreated whenever the library changes, which is
   * the same call `rebuildConfig` makes for the same framework reason.
   *
   * The alternative -- a text field where the user types a name -- would not
   * need rebuilding and would let them point a button at a world that does not
   * exist, which is exactly the dangling reference the dropdown prevents.
   */
  private buildWorldSlots(folder: FolderApi): void {
    const choices = this.worldChoices;
    for (let i = 0; i < ASSIGNABLE_WORLDS; i++) {
      const key = worldKey(i);
      // The options map Tweakpane wants: label -> value. DEFAULT FIRST, naming
      // what the pack puts here, then None, then the pack's worlds and the
      // library's.
      const packDefault = choices.packDefaults[i] ?? '';
      const options: Record<string, string> = {
        [`Default (${packDefault === '' ? 'none' : packDefault})`]: FOLLOW_PACK,
        'None': NO_WORLD,
      };
      for (const b of choices.builtins) options[`${b.label} (built-in)`] = b.ref;
      for (const name of choices.library) options[name] = name;

      // A STORED REFERENCE THAT NO LONGER EXISTS is kept as an option rather
      // than silently reset, so a button assigned to a world that was deleted
      // shows what it is pointing at instead of quietly reading "None". The
      // panel marks it as missing; see `SandUi`.
      const current = this.worldValues[key] ?? FOLLOW_PACK;
      if (!Object.values(options).includes(current)) {
        options[`${current} (missing)`] = current;
      }

      const blade = folder.addBinding(this.worldValues, key, {
        label: `World ${i + 1}`,
        options,
      });
      blade.element.title =
        `Which world the panel's World ${i + 1} button loads. Default follows ` +
        'the shipped world pack, so it changes when the pack does; None ' +
        'leaves the button empty.';
      blade.on('change', () => {
        const value = String(this.worldValues[key] ?? FOLLOW_PACK);
        this.callbacks.onAssignWorld(i, value === FOLLOW_PACK ? null : value);
      });
      this.worldBlades.push(blade);
    }
  }

  private setWorldValues(refs: readonly (string | null)[]): void {
    for (let i = 0; i < ASSIGNABLE_WORLDS; i++) {
      this.worldValues[worldKey(i)] = refs[i] ?? FOLLOW_PACK;
    }
  }

  /**
   * Rebuild the dropdowns with new choices.
   *
   * Called after a save or a delete, because both change which worlds the
   * buttons may point at -- and a dropdown built before a save would not offer
   * the world the user just created, which is the first thing they would try to
   * assign it to.
   */
  refreshWorlds(choices: WorldChoices, refs: readonly (string | null)[]): void {
    this.worldChoices = choices;
    this.setWorldValues(refs);
    const folder = this.worldFolder;
    if (folder === null) return;
    for (const blade of this.worldBlades) blade.dispose();
    this.worldBlades = [];
    this.buildWorldSlots(folder);
  }

  /**
   * Collect a name for a new world, and confirm an overwrite.
   *
   * THE OVERWRITE PROMPT IS HERE rather than in the store, matching
   * `ConfigStore.write`'s stance: the store does what it is told, and "are you
   * sure" belongs where the user can see what they are about to replace.
   *
   * `nameTaken` is supplied by the host rather than read from a store this class
   * holds, which keeps `SandPrefs` free of storage entirely -- it builds panels
   * and issues callbacks, and that is all it has ever done.
   */
  private promptSaveWorld(): void {
    const name = window.prompt('Save world as:', '');
    if (name === null) return;
    const trimmed = name.trim();
    if (trimmed === '') return;
    if (isReservedWorldName(trimmed)) {
      window.alert(`A world name may not start with "${BUILTIN_PREFIX}".`);
      return;
    }
    if (
      this.worldChoices.library.includes(trimmed) &&
      !window.confirm(`"${trimmed}" already exists. Replace it?`)
    ) {
      return;
    }
    this.callbacks.onSaveWorld(trimmed);
  }

  /**
   * The pool folder: what compaction is doing, and the controls for it.
   *
   * ## Why these three numbers and not a particle count alone
   *
   * A sand world's cost is not "how many particles exist" -- it is HOW FAR EVERY
   * PASS HAS TO SWEEP, which is the high-water mark. The two come apart exactly
   * when compaction matters: erase a full world and Live goes to zero while Mark
   * stays where it was, and every pass keeps paying the old price for particles
   * that are gone. Showing Live without Mark would make that state look healthy.
   *
   * Occupancy is the ratio, surfaced because it is the number that says whether
   * anything is wrong: at 100% the buffer is packed and there is nothing to win,
   * and at 5% the world is paying twenty invocations per particle that exists.
   *
   * Folded and placed below Max Particles because it is a diagnostic, not a
   * setting -- it is read when something is slow, not adjusted in normal use.
   */
  private buildPool(page: TabPageApi): void {
    const folder = page.addFolder({ title: 'Particle pool', expanded: false });
    this.poolFolder = folder;

    // MONITORS, not bindings: `readonly` is what makes Tweakpane render these as
    // a display rather than as an editable field. A user cannot type a new
    // high-water mark, and offering a box that looks like they could would be a
    // lie about what the number is.
    const live = folder.addBinding(this.poolValues, 'live', {
      label: 'Live',
      readonly: true,
    });
    live.element.title =
      'Particles currently alive, from the free-list head. A frame or two ' +
      'stale — the head is read back asynchronously, never synchronously.';

    const mark = folder.addBinding(this.poolValues, 'mark', {
      label: 'Mark',
      readonly: true,
    });
    mark.element.title =
      'The high-water mark: how far every pass over the entities actually ' +
      'sweeps. THIS is what a large particle cap costs, not the live count. ' +
      'It rises as particles are painted and only falls when the pool empties ' +
      'completely or you compact.';

    const occ = folder.addBinding(this.poolValues, 'occupancy', {
      label: 'Occupancy',
      readonly: true,
    });
    occ.element.title =
      'Live ÷ Mark — the fraction of the swept range that is doing any work. ' +
      '100% is packed. A low value means the passes are sweeping mostly dead ' +
      'slots, which is what compaction exists to fix.';

    // THE SWEEP. Tier 2 runs over many frames, so it needs a readout of its own
    // -- a button whose effect arrives two seconds later, with nothing saying it
    // is working, is indistinguishable from a button that does nothing. That is
    // the mistake this panel already made once.
    const sweep = folder.addBinding(this.poolValues, 'sweep', {
      label: 'Sweep',
      readonly: true,
    });
    sweep.element.title =
      'Compaction packs the live particles to the front of the buffer so the ' +
      'mark can fall. It runs entirely on the GPU in a single frame, which ' +
      'that frame gives up its physics step for. Nothing can interrupt it.';

    // AUTOMATIC COMPACTION. Fires when occupancy drops below 70% and the mark
    // is large enough for the saving to be worth a frame, with a cooldown so a
    // world being actively painted cannot compact every few frames.
    //
    // No quiet period, unlike the incremental sweep this replaced: that had to
    // wait for the brush to stop, because a stroke would abort a sweep and the
    // abort was expensive. A GPU compaction takes one frame on which the brush
    // simply does not run.
    const auto = folder.addBinding(this.poolValues, 'autoCompact', {
      label: 'Auto compact',
    });
    auto.element.title =
      'Compact automatically when the buffer falls below 70% occupancy. Costs ' +
      'one frame, which skips its physics step, and waits two seconds between ' +
      'compactions so painting cannot trigger a run of them.';
    auto.on('change', () => {
      this.callbacks.onAutoCompact(Boolean(this.poolValues['autoCompact']));
    });

    // THE KILL SWITCH. Compaction is the only thing on the Dev tab that changes
    // a bound the physics reads, so being able to take it out of the picture in
    // one click is what makes a suspicious world diagnosable.
    const pause = folder.addBinding(this.poolValues, 'compactionPaused', {
      label: 'Pause compaction',
    });
    pause.element.title =
      'Stop the per-frame pool ordering and the automatic mark drop. For ' +
      'telling whether odd behaviour is compaction or something else. Compact ' +
      'Now still works while this is on.';
    pause.on('change', () => {
      this.callbacks.onCompactionPaused(Boolean(this.poolValues['compactionPaused']));
    });

    const button = folder.addButton({ title: 'Compact now' });
    button.element.title =
      'Pack the live particles to the front of the buffer and rebuild the ' +
      'free list, so every pass stops sweeping dead slots. Runs on the GPU in ' +
      'one frame, which skips its physics step. No readback, nothing to ' +
      'interrupt.';
    button.on('click', () => this.callbacks.onCompactNow());

    // THE AUDIT BUTTON. Reads both buffers back and checks the pool's
    // invariants, so a suspicion becomes a specific, named violation with a
    // count. Every compaction bug so far has been one of these, found by eye
    // and reported after the fact -- this is what closes that gap.
    //
    // The full report goes to the CONSOLE, not the status line: it is several
    // lines with example indices, and it is worth keeping a scrollback of.
    // AUDIT AUTOMATICALLY AFTER EVERY SWEEP. The single most useful setting
    // here while hunting: a violation is reported the instant the operation
    // that caused it finishes, rather than whenever someone thinks to press the
    // button. Without it the evidence of WHICH operation broke things is gone
    // by the time the symptom is visible.
    //
    // Off by default because it stalls the pipeline once per sweep.
    const afterSweep = folder.addBinding(this.poolValues, 'auditAfterSweep', {
      label: 'Audit after sweep',
    });
    afterSweep.element.title =
      'Run the audit automatically whenever a sweep ends, aborted or ' +
      'completed, and log the result. Catches a violation at the moment it ' +
      'appears instead of minutes later. Costs one pipeline stall per sweep.';
    afterSweep.on('change', () => {
      this.callbacks.onAuditAfterSweep(Boolean(this.poolValues['auditAfterSweep']));
    });

    const audit = folder.addButton({ title: 'Audit pool' });
    audit.element.title =
      'Read the entity buffer and the free list and check that they agree: ' +
      'no live index offered as free, no double frees, no leaked dead slots, ' +
      'and nothing alive above the mark. Full report in the console. ' +
      'STALLS THE PIPELINE — it is a diagnostic, not a frame-path operation.';
    audit.on('click', () => this.callbacks.onAuditPool());
  }

  /**
   * Push a frame's pool numbers into the readouts.
   *
   * Called every frame from the frame loop. Cheap: it writes four strings and
   * refreshes the folder, and Tweakpane does nothing if the folder is collapsed
   * -- which it is by default, so the common case costs the formatting alone.
   *
   * FORMATTED HERE rather than in the orchestrator, because these are display
   * strings and the orchestrator should not own a locale.
   */
  setCompactionStats(stats: {
    live: number;
    mark: number;
    capacity: number;
    occupancy: number;
    paused: boolean;
    compactPending: boolean;
    autoCompact: boolean;
  }): void {
    // ONE FRAME, so there is no progress to show -- only whether a compaction
    // is queued for the next frame or nothing is happening.
    const sweep = stats.compactPending ? 'queued' : 'idle';
    const live = stats.live.toLocaleString();
    // WITH THE CAPACITY, because the mark is meaningless alone: 400,000 is
    // excellent against a 3M cap and catastrophic against a 400k one.
    const mark =
      `${stats.mark.toLocaleString()} / ${stats.capacity.toLocaleString()}`;
    const occ = `${Math.round(stats.occupancy * 100)}%`;

    // GUARDED, because `refresh()` rebuilds every blade's DOM text and this runs
    // at frame rate. The live count moves constantly while painting but is
    // static the rest of the time, so the guard makes the common case free.
    if (
      live === this.poolValues['live'] &&
      mark === this.poolValues['mark'] &&
      occ === this.poolValues['occupancy'] &&
      sweep === this.poolValues['sweep'] &&
      stats.autoCompact === this.poolValues['autoCompact'] &&
      stats.paused === this.poolValues['compactionPaused']
    ) {
      return;
    }

    this.poolValues['live'] = live;
    this.poolValues['mark'] = mark;
    this.poolValues['occupancy'] = occ;
    this.poolValues['sweep'] = sweep;
    this.poolValues['autoCompact'] = stats.autoCompact;
    this.poolValues['compactionPaused'] = stats.paused;
    // The FOLDER, not the whole pane: refreshing the pane would also rewrite
    // every Prefs and Config blade, including one the user may be mid-drag on.
    this.poolFolder?.refresh();
  }

  // -------------------------------------------------------------------------
  // Config -- the selected palette square's settings
  // -------------------------------------------------------------------------

  /**
   * Rebuild the Config tab if the selection (or its contents) changed.
   *
   * Called every frame. The two guards make that cheap: nothing happens unless
   * the slot index or the square's generation actually moved.
   *
   * THE GENERATION IS WHAT MAKES RIGHT-CLICK-LOAD AUTHORITATIVE. Loading a
   * config into the shown square must throw away whatever the sliders were
   * showing and display the file's values -- the requirement is that a load
   * "always overrides these settings and sets things back to the saved
   * config's". The palette bumps a counter on every `set`, and a changed counter
   * forces the rebuild that re-reads from the square.
   */
  syncConfig(): void {
    // THE PICKER FOLLOWS THE SELECTION, and is checked before the early return
    // below -- a swatch's colour can change without its generation moving (the
    // picker itself does exactly that, and `setColor` deliberately does not
    // bump), so gating this on the same guard would leave the input stale.
    this.syncSwatchColor();

    const slot = this.palette.selected;
    const generation = this.palette.generationOf(slot);
    if (slot === this.shownSlot && generation === this.shownGeneration) return;
    this.shownSlot = slot;
    this.shownGeneration = generation;
    this.rebuildConfig();
  }

  private rebuildConfig(): void {
    for (const child of [...this.configPage.children]) child.dispose();

    const slot = this.shownSlot;
    const entry = this.palette.at(slot);
    if (entry.config === null || entry.world === null) {
      this.configPage.addBlade({
        view: 'text',
        label: 'Empty',
        parse: (v: string) => v,
        value: 'Right-click a square to load',
        disabled: true,
      });
      return;
    }

    // A flat mirror of both records. They are separate types with no colliding
    // field names, so one object can back both and each blade writes the lane
    // its registry entry names.
    this.configValues = { ...entry.config, ...entry.world } as Record<string, unknown>;

    const folders = new Map<string, FolderApi>();
    for (const setting of SETTINGS) {
      if (setting.source !== CONFIG && setting.source !== WORLD) continue;
      if (!(setting.field in this.configValues)) continue;

      let folder = folders.get(setting.group);
      if (folder === undefined) {
        folder = this.configPage.addFolder({ title: setting.group, expanded: false });
        folders.set(setting.group, folder);
      }
      this.bindConfig(folder, setting, slot);
    }

    // WORLD settings on a non-master square are stored and saved, but do not
    // govern the running scene -- only the master's do. Saying so is better than
    // a knob that silently does nothing.
    //
    // THE APPEARANCE SETTINGS ARE NOT AMONG THEM, and this note said otherwise
    // for exactly as long as the camera took one Color Sensitivity per frame
    // from the master. It reads the whole table per particle now
    // (`palette.appearanceForUpload`), so every square's Color Sensitivity and
    // Color Offset govern its own material. Naming them here again would send
    // an author to the master square to change a colour that is not there.
    if (slot !== MASTER_SLOT) {
      this.configPage
        .addBlade({
          view: 'text',
          label: 'Note',
          parse: (v: string) => v,
          value: 'Trail Persistence/Stiffness and Boundary apply from the master square only',
          disabled: true,
        })
        .element.setAttribute(
          'title',
          'This square is not the master element, so its Trail Persistence, ' +
            'Trail Stiffness and Boundary settings are saved with it but do not ' +
            'govern the scene. Trail Weight is its own.',
        );
    }

    this.configPage
      .addButton({ title: 'Save As…' })
      .on('click', () => this.promptSave(slot));
  }

  private bindConfig(folder: FolderApi, setting: Setting, slot: number): void {
    const blade = folder.addBinding(
      this.configValues,
      setting.field,
      paramsFor(setting),
    );
    if (setting.help !== '') blade.element.title = setting.help;

    blade.on('change', () => {
      const entry = this.palette.at(slot);
      if (entry.config === null || entry.world === null) return;
      // Trail Weight's jump across zero: a drag into the dead zone lands on
      // the floor on its own side, and the slider is redrawn to say so.
      const raw = this.configValues[setting.field];
      if (typeof raw === 'number') {
        const snapped = outsideMinMagnitude(setting, raw);
        if (snapped !== raw) {
          this.configValues[setting.field] = snapped;
          blade.refresh();
        }
      }
      // Split the flat mirror back into its two records by asking the registry
      // which one each field came from -- the same split that built it.
      const config = { ...entry.config } as Record<string, unknown>;
      const world = { ...entry.world } as Record<string, unknown>;
      for (const s of SETTINGS) {
        if (!(s.field in this.configValues)) continue;
        if (s.source === CONFIG) config[s.field] = this.configValues[s.field];
        else if (s.source === WORLD) world[s.field] = this.configValues[s.field];
      }
      this.callbacks.onConfigEdit(
        slot,
        config as unknown as SimulationConfig,
        world as unknown as WorldSettings,
      );
    });
  }

  private promptSave(slot: number): void {
    const suggested = this.palette.at(slot).name || 'Untitled';
    const name = window.prompt('Save config as:', suggested);
    if (name === null) return;
    const trimmed = name.trim();
    if (trimmed === '') return;
    this.callbacks.onSaveConfig(slot, trimmed);
  }

  get preferences(): Preferences {
    return this.committed;
  }

  /**
   * Adopt preferences changed from outside the panel, and redraw the sliders.
   *
   * ## Why loading a world needs this
   *
   * Every blade here binds to `prefValues`, a plain mirror the panel writes and
   * reads. Nothing watches the real `Preferences` -- there was never a second
   * writer, so there was nothing to watch for.
   *
   * A world load is that second writer. Without this the simulation would adopt
   * the world's physics rate while the Prefs tab kept showing the old one, and
   * the next touch of any OTHER slider would commit the whole stale mirror back
   * over the world's values -- silently undoing most of what was just loaded.
   *
   * `committed` moves too, not just the mirror: it is what each blade diffs
   * against when it builds the next `Preferences`, so leaving it behind would
   * reintroduce the same staleness one layer down.
   */
  adoptPreferences(prefs: Preferences): void {
    this.committed = prefs;
    for (const [key, value] of Object.entries(prefs)) {
      this.prefValues[key] = value;
    }
    // The whole pane, because a world may have moved several preferences at
    // once and they are spread across every folder.
    this.pane.refresh();
    this.lightPresets?.refresh(this.prefValues);
  }

  dispose(): void {
    // Hands the preview canvas back. Does NOT stop the camera.
    this.cameraControls?.dispose();
    this.pane.dispose();
  }
}

/**
 * The mirror key for world button `i`.
 *
 * Tweakpane binds to a property NAME on an object, so the four dropdowns need
 * four distinct keys. Derived rather than written out, so the count lives only
 * in `ASSIGNABLE_WORLDS`.
 */
function worldKey(index: number): string {
  return `world${index + 1}`;
}

/** Tweakpane binding params derived from a registry entry. */
function paramsFor(setting: Setting): Record<string, unknown> {
  const params: Record<string, unknown> = { label: setting.label };
  if (setting.kind === CHOICE && setting.options.length > 0) {
    // Tweakpane wants {label: value}; the registry's INDEX is the stored value,
    // which is why its options are an ordered tuple.
    const options: Record<string, number> = {};
    setting.options.forEach((name, index) => {
      options[name] = index;
    });
    params['options'] = options;
    return params;
  }
  if (setting.kind === BOOL) return params;
  if (setting.kind === COLOR) {
    params['view'] = 'color';
    return params;
  }
  params['min'] = setting.lo;
  // Too wide for a straight slider, which these are here. A box to drag or type in.
  if (setting.source === PREFS && setting.curve !== 1) return params;
  params['max'] = setting.hi;
  if (setting.kind === INT) params['step'] = 1;
  return params;
}
