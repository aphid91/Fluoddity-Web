/**
 * Light view presets: every Light setting at once, under a name.
 *
 * Two come with the app and cannot be changed; the rest are the user's own, kept
 * in one `localStorage` record that the studio and Fluoddity Sand share. They
 * are not preferences: restoring the preference defaults leaves them alone.
 *
 * The built-in ones say nothing about Light Quality or Alternate Sweeps, which are
 * about the machine rather than the look. The user's own record everything.
 */

import {
  DEFAULT_PREFERENCES,
  PREFERENCE_KEYS,
  type PreferenceKey,
  type PreferenceStorage,
  type Preferences,
  browserStorage,
  coerce,
  upgradeLight,
} from '../prefs/preferences.ts';
import { DRIFTS } from './lightDrift.ts';
import { colorOfHue } from './lightColor.ts';

export type LightField = Extract<PreferenceKey, `light${string}`>;
export type LightPresetSettings = Readonly<Partial<Record<LightField, number>>>;

export interface LightPreset {
  readonly name: string;
  readonly settings: LightPresetSettings;
}

/** By prefix, so that a new Light setting is in every preset without being listed. */
export const LIGHT_FIELDS = PREFERENCE_KEYS.filter((k): k is LightField =>
  k.startsWith('light'),
);

/** What the dropdown says when the settings are nobody's preset. */
export const CUSTOM_NAME = 'Custom';
export const MAX_NAME_LENGTH = 40;
export const LIGHT_PRESETS_KEY = 'fluoddity.lightPresets';

function builtIn(name: string, changes: LightPresetSettings = {}): LightPreset {
  const { lightQuality: _q, lightAlternate: _a, ...look } = lightFieldsOf(DEFAULT_PREFERENCES);
  return { name, settings: { ...look, ...changes } };
}

export const BUILT_IN_PRESETS: readonly LightPreset[] = [
  builtIn('Default'),
  // Every third cohort a gold lamp and nothing coloured but by Hue Drag; what
  // stands in front of the light is a black silhouette with violet insides.
  builtIn('Amber', {
    lightSignal: 1,
    lightRatio: 0.333,
    // Hard edges: with a third lit, the next cohort in line is just outside.
    lightSoftness: 0,
    lightHueDrag: 0.9,
    lightHaze: 0,
    lightShadows: 0.2,
    lightAir: 0.4,
    lightTint: 1,
    lightTintColor: colorOfHue(0.09, 0.6),
    lightMoonlight: 0,
  }),
  // Whoever is in the dark lights up, and so is no longer in the dark.
  builtIn('Fireflies', {
    lightSignal: 9,
    lightSensitivity: -1,
    // Not how many: whoever has less light than about these lamps give settles there.
    lightRatio: 0.65,
    lightSoftness: 0.6,
    lightStrength: 1.6,
    lightHaze: 1.2,
    lightAfterglow: 0.85,
    lightHueDrag: 0.5,
    lightTint: 0.85,
    lightTintColor: colorOfHue(0.17, 0.75),
    lightMoonlight: 0.2,
  }),
  // Two signals at once: rings and spokes make a spiral, and Drift turns it.
  builtIn('Kaleidoscope', {
    lightSignal: 10,
    lightSensitivity: 2,
    lightSignal2: 11,
    lightSensitivity2: 3,
    lightRatio: 0.3,
    lightDrift: 0.15,
    lightSoftness: 0.4,
  }),
];

/** The Light settings out of a full set of preferences. */
export function lightFieldsOf(prefs: Preferences): Record<LightField, number> {
  return Object.fromEntries(LIGHT_FIELDS.map((k) => [k, prefs[k]])) as Record<LightField, number>;
}

/** A name as it is stored: one line, no spaces around it, not too long. */
export function cleanName(name: string): string {
  return name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH).trim();
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Whether the user may save under this name: not empty, and not one of ours. */
export function isUsableName(name: string): boolean {
  const clean = cleanName(name);
  return (
    clean !== '' &&
    !sameName(clean, CUSTOM_NAME) &&
    !BUILT_IN_PRESETS.some((p) => sameName(p.name, clean))
  );
}

/**
 * Read the user's presets. Never throws, like `loadPreferences`: anything
 * unusable is dropped, and a setting that did not exist when the preset was
 * saved gets its default.
 */
export function loadLightPresets(
  storage: PreferenceStorage | null = browserStorage(),
): readonly LightPreset[] {
  let data: unknown;
  try {
    data = JSON.parse(storage?.getItem(LIGHT_PRESETS_KEY) ?? '[]');
  } catch (e) {
    console.warn(`Could not read the Light presets: ${String(e)}`);
    return [];
  }
  if (!Array.isArray(data)) return [];
  const presets: LightPreset[] = [];
  for (const entry of data as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { name, settings } = entry as { name?: unknown; settings?: unknown };
    if (typeof name !== 'string' || typeof settings !== 'object' || settings === null) continue;
    const clean = cleanName(name);
    if (!isUsableName(clean) || presets.some((p) => sameName(p.name, clean))) continue;
    const known: Record<string, number> = { ...BUILT_IN_PRESETS[0]!.settings };
    const stored = upgradeLight(settings as Record<string, unknown>);
    for (const field of LIGHT_FIELDS) {
      const value = coerce(field, stored[field]);
      if (typeof value === 'number') known[field] = value;
    }
    presets.push({ name: clean, settings: known });
  }
  return presets;
}

/** The user's presets, and the one they last picked. */
export class LightPresets {
  private own: readonly LightPreset[];
  private picked = '';
  private readonly storage: PreferenceStorage | null;

  constructor(storage: PreferenceStorage | null = browserStorage()) {
    this.storage = storage;
    this.own = loadLightPresets(storage);
  }

  /** In the dropdown's order: ours, then the user's by name. */
  names(): string[] {
    const own = this.own.map((p) => p.name).sort((a, b) => a.localeCompare(b));
    return [...BUILT_IN_PRESETS.map((p) => p.name), ...own];
  }

  isOwn(name: string): boolean {
    return this.own.some((p) => sameName(p.name, cleanName(name)));
  }

  /** Pick a preset: what to change the settings to, or null if there is none. */
  pick(name: string): LightPresetSettings | null {
    const found = [...BUILT_IN_PRESETS, ...this.own].find((p) => p.name === name);
    if (found === undefined) return null;
    this.picked = name;
    return found.settings;
  }

  /**
   * Which preset these settings are, or `CUSTOM_NAME`. Worked out from the
   * settings rather than remembered, so moving any slider shows at once and
   * moving it back does too. The last pick only decides between equals.
   */
  nameOf(settings: LightPresetSettings): string {
    // Where a drifting preset has drifted to is not a change to it.
    const adrift = (p: LightPreset, k: LightField): boolean =>
      DRIFTS.some((d) => d.moves === k && (p.settings[d.rate] ?? 0) !== 0);
    const matches = [...this.own, ...BUILT_IN_PRESETS].filter((p) =>
      LIGHT_FIELDS.every((k) => 
          p.settings[k] === undefined || p.settings[k] === settings[k] || adrift(p, k),
      ),
    );
    return (matches.find((p) => p.name === this.picked) ?? matches[0])?.name ?? CUSTOM_NAME;
  }

  /**
   * Save under a name, replacing the user's own preset of that name. False when
   * the name is not usable or the browser would not store it.
   */
  save(name: string, settings: LightPresetSettings): boolean {
    if (!isUsableName(name)) return false;
    const preset = { name: cleanName(name), settings: { ...settings } };
    if (!this.write((all) => [...all, preset], preset.name)) return false;
    this.picked = preset.name;
    return true;
  }

  delete(name: string): boolean {
    return this.write((all) => all, cleanName(name));
  }

  /** `change` is given every stored preset but the one called `without`. */
  private write(
    change: (others: LightPreset[]) => LightPreset[],
    without: string,
  ): boolean {
    // Read again first: another tab, or Sand, may have saved since.
    const stored = this.storage === null ? this.own : loadLightPresets(this.storage);
    const next = change(stored.filter((p) => !sameName(p.name, without)));
    try {
      if (this.storage === null) return false;
      this.storage.setItem(LIGHT_PRESETS_KEY, JSON.stringify(next));
    } catch (e) {
      console.warn(`Could not store the Light presets: ${String(e)}`);
      return false;
    }
    this.own = next;
    return true;
  }
}
