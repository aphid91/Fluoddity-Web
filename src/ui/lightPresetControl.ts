/**
 * The Light presets, as controls: a dropdown, a name, Save and Delete.
 *
 * One control for both apps, which is why it is told how to change settings and
 * how to show help rather than knowing either app's way.
 *
 * Save and Delete act on the NAME FIELD, not the dropdown: once a slider has
 * moved the dropdown says Custom, and the field still says which preset the user
 * was working on. So picking one, changing it and pressing Save updates it.
 */

import type { ButtonApi, FolderApi, ListBladeApi, TextBladeApi } from 'tweakpane';
import {
  CUSTOM_NAME,
  LIGHT_FIELDS,
  LightPresets,
  type LightPresetSettings,
  MAX_NAME_LENGTH,
  cleanName,
  isUsableName,
} from '../light/lightPresets.ts';
import { spanRow } from './spanRow.ts';

export interface LightPresetHost {
  /** Whether to show the controls for making presets, and not only the dropdown. */
  readonly editable: boolean;
  readonly apply: (settings: LightPresetSettings) => void;
  readonly help: (element: HTMLElement, title: string, body: string) => void;
}

export interface LightPresetControl {
  /** Show what the settings are now. Cheap enough for every frame. */
  refresh(prefs: Readonly<Record<string, unknown>>): void;
}

/** How long Delete waits for its second click, and a message stays up. */
const PROMPT_MS = 3000;

/** These outlive the panel, which is rebuilt whenever Advanced is toggled. */
let shared: LightPresets | null = null;
/** What the name field holds, or null before anything has been put in it. */
let sharedName: string | null = null;

export function addLightPresets(folder: FolderApi, host: LightPresetHost): LightPresetControl {
  const presets = (shared ??= new LightPresets());
  let current: LightPresetSettings = {};
  /** True while this code, not the user, is writing to the dropdown. */
  let writing = false;
  let shownNames = '';

  const list = folder.addBlade({
    view: 'list',
    label: 'Preset',
    options: [{ text: CUSTOM_NAME, value: CUSTOM_NAME }],
    value: CUSTOM_NAME,
  }) as ListBladeApi<string>;
  const field = folder.addBlade({
    view: 'text',
    label: 'Preset Name',
    parse: (v: string) => v,
    value: sharedName ?? '',
  }) as TextBladeApi<string>;
  const saveButton = folder.addButton({ title: 'Save Preset' });
  const deleteButton = folder.addButton({ title: 'Delete Preset' });

  for (const blade of [field, saveButton, deleteButton]) blade.hidden = !host.editable;

  list.element.dataset['setting'] = 'prefs.lightPreset';
  field.element.dataset['setting'] = 'prefs.lightPreset.name';
  spanRow(saveButton.element, 'prefs.lightPreset.save');
  spanRow(deleteButton.element, 'prefs.lightPreset.delete');
  host.help(
    list.element,
    'Preset',
    '(Light View) Sets every Light setting at once. Custom means they match no preset.',
  );
  host.help(
    field.element,
    'Preset Name',
    'The name Save Preset and Delete Preset act on. Use the name of one of your ' +
      'presets to replace it.',
  );
  const input = field.element.querySelector('input');
  if (input !== null) {
    input.maxLength = MAX_NAME_LENGTH;
    input.placeholder = 'Name to save as';
    // Tweakpane reports a text field when it is left; the buttons follow typing.
    input.addEventListener('input', () => {
      sharedName = input.value;
      paintButtons();
    });
  }
  const name = (): string => cleanName(input?.value ?? field.value);

  const paintSave = labelled(saveButton);
  const paintDelete = labelled(deleteButton);
  /** The name Delete has been pressed once for. */
  let asking: string | null = null;

  function setName(value: string): void {
    sharedName = value;
    field.value = value;
    paintButtons();
  }

  function paintButtons(): void {
    if (asking !== name()) asking = null;
    const own = presets.isOwn(name());
    saveButton.disabled = !isUsableName(name());
    deleteButton.disabled = !own;
    paintSave(own ? 'Update Preset' : 'Save Preset');
    paintDelete(asking === null ? 'Delete Preset' : 'Click Again to Delete');
  }

  function paintList(): void {
    const shown = presets.nameOf(current);
    const names = presets.names();
    if (shown === CUSTOM_NAME) names.unshift(CUSTOM_NAME);
    const key = JSON.stringify(names);
    writing = true;
    try {
      // Only on a change: rebuilding the options shuts an open dropdown.
      if (key !== shownNames) {
        shownNames = key;
        list.options = names.map((text) => ({ text, value: text }));
      }
      if (list.value !== shown) list.value = shown;
    } finally {
      writing = false;
    }
  }

  list.on('change', (ev) => {
    if (writing) return;
    const settings = presets.pick(ev.value);
    if (settings === null) return;
    setName(presets.isOwn(ev.value) ? ev.value : '');
    host.apply(settings);
  });

  saveButton.on('click', () => {
    const saved = presets.save(name(), current);
    paintButtons();
    paintList();
    paintSave(saved ? 'Saved' : 'Could Not Save', true);
  });

  deleteButton.on('click', () => {
    const target = name();
    if (asking !== target) {
      asking = target;
      paintButtons();
      setTimeout(() => {
        if (asking !== target) return;
        asking = null;
        paintButtons();
      }, PROMPT_MS);
      return;
    }
    asking = null;
    // The settings stay as they are and the name stays in the field, so Save
    // puts back what is on screen.
    const deleted = presets.delete(target);
    paintButtons();
    paintList();
    if (!deleted) paintDelete('Could Not Delete', true);
  });

  paintButtons();
  return {
    refresh(prefs) {
      if (LIGHT_FIELDS.every((k) => prefs[k] === current[k])) return;
      current = Object.fromEntries(
        LIGHT_FIELDS.map((k) => [k, prefs[k]]),
      ) as LightPresetSettings;
      paintList();
      // On arriving with one of the user's presets on, it is the one being
      // worked on, just as if it had been picked.
      if (sharedName === null) setName(presets.isOwn(list.value) ? list.value : '');
    },
  };
}

/** Sets a button's title; a `brief` one goes back to the last lasting one. */
function labelled(button: ButtonApi): (title: string, brief?: boolean) => void {
  let lasting = button.title;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (title, brief = false) => {
    clearTimeout(timer);
    if (brief) timer = setTimeout(() => (button.title = lasting), PROMPT_MS / 2);
    else lasting = title;
    if (button.title !== title) button.title = title;
  };
}
