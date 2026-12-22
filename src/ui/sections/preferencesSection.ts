/**
 * The Preferences section: editor state.
 *
 * The port of `ui/preferences_window.py`. Separate from the Project section
 * because these are a different KIND of state: Project edits a config -- the
 * thing you save, load and share -- while Preferences is how your editor is set
 * up. **Loading someone else's config changes the former and must never change
 * the latter**, which is exactly the `source == PREFS` split in the registry.
 * That split is now also which side of the screen each panel is on.
 *
 * One of the two tabs in the right-hand panel; Drawing Controls is the other.
 * The host is `sections/settingsSection.ts`, which owns the tab strip.
 *
 * ## The Editor folder is gone, and with it the global tier
 *
 * It held one checkbox, and that checkbox governed BOTH windows -- so wanting
 * an advanced preference also unfolded every advanced physics slider. Each
 * panel now carries its own Advanced checkbox at the top, and this one answers
 * for this tab alone. `ui/advancedToggle.ts` builds it; the flags persist, and
 * the reasoning for both changes is in those two files.
 */

import type { FolderApi } from 'tweakpane';
import type { Status } from '../../orchestrator/commands.ts';
import { type ControlBinding, addControl } from '../controls.ts';
import { PREFS, grouped, settingFor } from '../settingsSpec.ts';
import { addAdvancedToggle } from '../advancedToggle.ts';
import { type LightPresetControl, addLightPresets } from '../lightPresetControl.ts';
import { spanRow } from '../spanRow.ts';
import { type SectionContext, type SectionHandle, bindingsOnly } from './section.ts';

export function buildPreferencesSection(
  folder: FolderApi,
  status: Status,
  ctx: SectionContext,
): SectionHandle {
  const bindings: ControlBinding[] = [];
  /** Set by the calibrate button, so `refresh` can keep its label current. */
  let paintCalibrateButton: (() => void) | null = null;
  let lightPresets: LightPresetControl | null = null;
  /**
   * The archive buttons' blades, hidden while Strong Logging is off.
   *
   * **NOT `revealsOn`, and it is not an oversight.** That mechanism resolves a
   * `Setting`'s governing field and is applied by `Panel.applyVisibility`, which
   * walks `ControlBinding`s -- and these are buttons, which have no registry
   * entry and produce no binding. Giving them one would mean inventing a
   * `Setting` for something that stores no value, which is exactly what
   * `advancedToggle.ts` declined to do for the same reason.
   *
   * So the section owns their visibility and applies it from `refresh`, which is
   * the same per-frame pass `applyVisibility` runs in. `blade.hidden` rather than
   * a rebuild, for the reason that method gives: a rebuild would drop folder
   * expansion state to change a class.
   */
  const archiveButtons: { hidden: boolean }[] = [];
  /** The Light groups, hidden whole while another view is showing. */
  const lightFolders: FolderApi[] = [];
  let paintLightToggle: ((on: boolean) => void) | null = null;

  // FIRST, above the groups it governs. See `projectSection.ts`.
  addAdvancedToggle(folder, 'advancedPreferences', ctx);

  for (const [group, settings] of grouped(ctx.advanced, [PREFS])) {
    const sub = folder.addFolder({ title: group || 'Settings', expanded: true });
    (sub.element as HTMLElement).dataset['group'] = group;
    if (group.startsWith('Light')) lightFolders.push(sub);
    // Above the sliders it moves, all of them at once.
    if (group === 'Light') {
      lightPresets = addLightPresets(sub, {
        editable: ctx.advanced,
        apply: (chosen) => {
          for (const [field, value] of Object.entries(chosen)) {
            const setting = settingFor(PREFS, field);
            if (setting !== null) ctx.send({ kind: 'editSetting', setting, value });
          }
        },
        help: (element, title, body) => ctx.tooltip.attach(element, { title, body }),
      });
    }
    for (const setting of settings) {
      bindings.push(addControl(sub, setting, status, ctx));

      // **DIRECTLY BENEATH THE SLIDER IT TUNES.** The button is about this one
      // control, so it goes in the same folder immediately after it rather than
      // at the foot of the group -- a calibrate button several rows below the
      // thing it calibrates reads as belonging to whatever it happens to sit
      // under.
      //
      // Built here rather than by the panel because this is the only code that
      // knows where the Physics Rate row IS. Absent when `calibrateRate` is
      // (the DOM tests), which leaves no button rather than an inert one.
      if (setting.field === 'physicsSteps' && ctx.calibrateRate !== undefined) {
        paintCalibrateButton = addCalibrateButton(sub, ctx.calibrateRate);
      }

      // **DIRECTLY BENEATH THE CHECKBOX THEY SERVE**, for the reason the
      // calibrate button sits under Physics Rate: a button several rows away
      // reads as belonging to whatever it happens to sit under.
      //
      // BUILT ALWAYS, SHOWN CONDITIONALLY -- see `archiveButtons`. They are
      // hidden while Strong Logging is off, so someone who has never turned the
      // feature on sees one checkbox rather than three rows of machinery for a
      // database they do not have. Absent entirely only where the host supplies
      // no handler (the DOM tests), which leaves no button rather than an inert
      // one.
      if (setting.field === 'strongLogging' && ctx.downloadArchive !== undefined) {
        archiveButtons.push(addDownloadArchiveButton(sub, ctx.downloadArchive));
      }
      // AFTER the download button, deliberately: the safe action is the one
      // reached first, and "keep a copy before discarding it" is the order these
      // two are meant to be used in.
      if (setting.field === 'strongLogging' && ctx.clearArchive !== undefined) {
        archiveButtons.push(addClearArchiveButton(sub, ctx.clearArchive));
      }
    }
    // Last in Display, so directly above the Light groups it opens.
    if (group === 'Display') paintLightToggle = addLightToggle(sub, ctx);
  }

  const inner = bindingsOnly(bindings);
  return {
    ...inner,
    refresh: (s, input) => {
      inner.refresh(s, input);
      // The label carries the run's progress, so it changes every probe. Cheap:
      // `paintCalibrateButton` guards on the rendered string.
      paintCalibrateButton?.();
      const lit = s.camMode === 'light';
      paintLightToggle?.(lit);
      for (const light of lightFolders) {
        if (light.hidden !== !lit) light.hidden = !lit;
      }
      // Empty while the panel is shut; see below.
      if ('lightRatio' in s.editPrefs) lightPresets?.refresh(s.editPrefs);

      // **READ FROM `editPrefs`, WHICH IS EMPTY WHILE THE PANEL IS SHUT** -- the
      // deliberate optimization in `settingsSources`. That makes the buttons
      // hide themselves whenever nothing can see them, which costs nothing and
      // is the same conclusion `isRevealed` reaches from the same absence: a
      // missing governing value counts as OFF.
      const on = s.editPrefs['strongLogging'] === true;
      for (const blade of archiveButtons) {
        // Guarded on an actual transition, because the setter touches class
        // lists and this runs every frame. Same reasoning as
        // `Panel.applyVisibility`.
        if (blade.hidden !== !on) blade.hidden = !on;
      }
    },
  };
}

/**
 * The checkbox for Light view: `L`, as a control. Returns its repainter.
 *
 * Not a registry entry, because it is not a preference: which view is showing
 * belongs to the camera, and `L` and the View menu change it too.
 */
function addLightToggle(folder: FolderApi, ctx: SectionContext): (on: boolean) => void {
  const isOn = (): boolean => ctx.status().camMode === 'light';
  const view = { on: isOn() };
  const blade = folder.addBinding(view, 'on', { label: 'Enable Radiance Cascades' });
  (blade.element as HTMLElement).dataset['setting'] = 'view.light';
  ctx.tooltip.attach(blade.element as HTMLElement, {
    title: 'Enable Radiance Cascades (L)',
    body:
      '(Expensive) Light View: particles glow, cast shadows and light each other. ' +
      'Its settings appear below while it is on',
  });
  blade.on('change', (ev) => {
    // The command is a toggle, so it is sent only on a disagreement.
    if (ctx.isRefreshing() || ev.value === isOn()) return;
    ctx.send({ kind: 'toggleLightView' });
  });
  return (on) => {
    if (view.on === on) return;
    view.on = on;
    blade.refresh();
  };
}

/**
 * The Clear Archive button.
 *
 * **OPENS A CONFIRMATION; IT DOES NOT CLEAR.** What this destroys cannot be
 * recreated by any means -- the states are reachable only by having visited
 * them, and re-visiting means retracing an exploration whose value was that it
 * was unrepeatable. That is a stronger case for a dialog than Reset Preferences
 * has, and it gets the same treatment. `Dialogs` owns the wording.
 *
 * No running state, unlike the download button: this returns as soon as the
 * dialog is up, and the work behind it happens after the user has agreed.
 */
function addClearArchiveButton(
  folder: FolderApi,
  clear: NonNullable<SectionContext['clearArchive']>,
): { hidden: boolean } {
  const button = folder.addButton({ title: 'Clear Archive…' });
  spanRow(button.element as HTMLElement, 'prefs.strongLogging.clear');
  // The ellipsis is doing real work: it is the convention for "this opens a
  // dialog" rather than "this acts now", which is what makes the button safe to
  // sit one row under a download the user came here for.
  button.on('click', () => {
    clear();
  });
  // The BLADE, so the caller can hide it. Returned rather than the element,
  // because `hidden` is Tweakpane's own property and setting it keeps the pane's
  // idea of the row in step with the DOM.
  return button;
}

/**
 * The Download Archive button.
 *
 * Full-width for the reason the calibrate button is: it acts on the checkbox
 * ABOVE it and has nothing to sit beside, and its label changes while it runs.
 *
 * **THE LABEL IS THE ONLY PROGRESS REPORT, and that is deliberate.** Reading a
 * large archive out of IndexedDB and serializing it takes a moment, and the
 * alternative -- a toast, or a `Status` field -- would put a research feature's
 * plumbing into the frame loop. A button that says "Preparing…" and then goes
 * back to its name is the whole of what this needs.
 */
function addDownloadArchiveButton(
  folder: FolderApi,
  download: NonNullable<SectionContext['downloadArchive']>,
): { hidden: boolean } {
  const TITLE = 'Download Archive';
  const button = folder.addButton({ title: TITLE });
  spanRow(button.element as HTMLElement, 'prefs.strongLogging.download');

  let running = false;
  button.on('click', () => {
    // A second click while the first export is still reading would start a
    // second pass over the same database and hand the user two files.
    if (running) return;
    running = true;
    button.title = 'Preparing…';
    void download()
      .catch((e: unknown) => {
        // Reported HERE rather than through `saveError`: that surface is for
        // lost work, and a failed research export is not that. See
        // `Orchestrator.startArchiving` for the same argument.
        console.warn(`Could not export the archive: ${String(e)}`);
      })
      .finally(() => {
        running = false;
        button.title = TITLE;
      });
  });
  // The blade, so the caller can hide it. See `addClearArchiveButton`.
  return button;
}

/**
 * The Auto-calibrate button, and a repaint closure for its label.
 *
 * Returns the repainter rather than taking a handle, so the caller does not have
 * to hold a Tweakpane object it otherwise has no use for.
 *
 * **A FULL-WIDTH BUTTON**, unlike the `label: ' '` used by Randomize in
 * `controls.ts`: that one sits beside a readout it belongs to, whereas this
 * spans the row because it acts on the slider ABOVE it and has nothing to sit
 * beside. It is also the one control here that takes seconds to complete, and
 * the width is what makes its changing label legible while it runs.
 */
function addCalibrateButton(
  folder: FolderApi,
  calibrate: NonNullable<SectionContext['calibrateRate']>,
): () => void {
  const button = folder.addButton({ title: calibrate.label() });
  // Full width, for this button's own reason as well as the shared one: it is
  // the one control here that takes SECONDS to complete, and the width is what
  // makes its changing label legible while it runs. See `spanRow`.
  spanRow(button.element as HTMLElement, 'prefs.physicsSteps.calibrate');

  // No `isRefreshing` guard: a button's click is always the user's. The guard
  // exists for BINDINGS, whose `change` fires on a programmatic refresh too.
  button.on('click', () => {
    if (calibrate.running()) calibrate.cancel();
    else calibrate.start();
  });

  let shown = '';
  return () => {
    const title = calibrate.label();
    if (title === shown) return;
    shown = title;
    button.title = title;
  };
}
