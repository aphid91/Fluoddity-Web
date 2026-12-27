/**
 * The swatch palette: forty config slots, of which a settable number are shown.
 *
 * ## The model
 *
 * A FLAT ARRAY OF FORTY. Slot 0 is the master. Nothing moves, ever.
 *
 * It was twenty in two rows of ten with an `X` key that swapped which row the
 * number keys addressed. Both the second row and the swap are gone: the swatch
 * bar is now a free-flowing strip along the bottom whose length is a dev slider,
 * and a "which row is active" flag has no visible referent in a strip that wraps
 * wherever the window happens to end. `1`-`0` now address the first ten slots
 * and nothing else, which is a smaller promise that stays true at every count.
 *
 * ## CAPACITY IS FIXED; ONLY THE DISPLAY VARIES
 *
 * `SLOT_COUNT` is a compile-time forty and the upload is always forty configs
 * long, because **a slot's index in `configsForUpload` IS its `config_index` on
 * the GPU** and every painted particle stores that index. A slider that actually
 * resized the array would renumber live slots on every change and silently
 * repoint every particle above the edit -- and shrinking it below a slot that
 * particles point at would leave them indexing past the end of `ConfigData`.
 *
 * So `visibleCount` draws fewer buttons and nothing else. A config parked in
 * slot 35 while the slider sits at 30 keeps its particles alive and correct; it
 * is merely not on screen. That is the whole reason the slider is safe to expose
 * as a dev control.
 *
 * ## The master slot
 *
 * Slot 0 owns the world settings -- trail persistence, diffusion, boundary --
 * because the engine has exactly one `WorldData` and one trail field. Every
 * other slot contributes its `ConfigData` (rule and physics) and its world
 * settings are discarded, read only by `isCompatible` to warn in the load menu.
 * It is also the one slot the load menu refuses to offer "None" for: an empty
 * master would leave the scene with no authored answer about trail persistence.
 */

import type { SwatchAppearance } from '../camera/cameraUniforms.ts';
import type { SimulationConfig, WorldSettings } from '../particleSystem/config.ts';
import { TOOL_CONFIG, type SandTool } from './tool.ts';
import {
  type SwatchColor,
  defaultSwatchColor,
  defaultSwatchColors,
} from './swatchColor.ts';

/**
 * How many slots exist, and therefore how long the GPU's `ConfigData` array is.
 *
 * FIXED, and larger than any sane visible count -- see the header on why this
 * cannot follow the slider. Forty is the ceiling the dev slider is clamped to,
 * so every reachable display count fits inside the allocation with no slack
 * logic anywhere.
 */
export const SLOT_COUNT = 40;

/** How many swatches a fresh session shows. */
export const DEFAULT_VISIBLE_COUNT = 30;

/** The fewest swatches the slider may show. Below this the bar is unusable. */
export const MIN_VISIBLE_COUNT = 5;

/**
 * How many swatches the number keys reach: `1`-`9` then `0`.
 *
 * Ten regardless of how many are shown. With the row swap gone this addresses
 * the first ten slots and nothing else -- see the header.
 */
export const KEYED_SLOTS = 10;

/**
 * How many worlds the World menu offers besides Custom.
 *
 * FOUR. The menu is two columns of three: the four worlds, then Custom… on
 * the last row by itself. It was five when worlds were a panel of six buttons.
 *
 * ## Why it lives here rather than beside the panel that draws it
 *
 * Three modules need it and they cannot all reach the same place: `sandPrefs.ts`
 * builds five dropdowns from it, `sandUi.ts` draws the buttons, and
 * `session.ts` clamps a stored selection against it. The first two import
 * Tweakpane and the DOM, so `session.ts` -- which is the storage format and must
 * stay testable under `node --test` -- cannot import either.
 *
 * `palette.ts` is the leaf all three already depend on. Putting the count here
 * is what stops it being written out three times and drifting, which is exactly
 * what a hand-kept `5` in the session parser was on its way to doing.
 */
export const ASSIGNABLE_WORLDS = 4;

/**
 * The slot whose world settings govern the whole scene.
 *
 * Zero, and fixed. The load menu offers no "None" for it and the UI marks it,
 * so the scene always has an authored world to run under.
 */
export const MASTER_SLOT = 0;

/**
 * One swatch.
 *
 * ALWAYS A CONFIG SWATCH now. `tool` is retained as a field so stored sessions
 * keep their shape and so a slot carries its own discriminator, but the field
 * tools moved to the left rail and nothing writes anything but `TOOL_CONFIG`
 * here. An empty swatch is one whose `config` is null.
 */
export interface PaletteSlot {
  readonly tool: SandTool | typeof TOOL_CONFIG;
  readonly config: SimulationConfig | null;
  /** The config's own world settings, kept for the compatibility test. */
  readonly world: WorldSettings | null;
  /** Display name: the config file's, or empty. */
  readonly name: string;
  /**
   * A captured picture shown in place of the colour -- see `swatchIcon.ts`.
   *
   * ON THE ENTRY, unlike the colour, because it belongs to the MATERIAL: it is
   * a picture of what this config looks like. Every `set` builds a fresh entry,
   * so loading a different config, pasting one or clearing the swatch drops the
   * icon with no extra bookkeeping, while `edit` and a rename (`{...entry}`)
   * keep it.
   */
  readonly icon?: string;
}

export const EMPTY_SLOT: PaletteSlot = {
  tool: TOOL_CONFIG,
  config: null,
  world: null,
  name: '',
};

/** Whether this swatch holds something the Brush could paint. */
export function isLoaded(slot: PaletteSlot): boolean {
  return slot.config !== null;
}

/**
 * Clamp a requested display count into what the palette can show.
 *
 * Exposed so the dev slider and the session parser clamp identically rather
 * than each picking their own bounds.
 */
export function clampVisibleCount(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_VISIBLE_COUNT;
  return Math.max(MIN_VISIBLE_COUNT, Math.min(SLOT_COUNT, Math.trunc(value)));
}

/**
 * Map a keyboard digit to a slot.
 *
 * `1`-`9` are slots 0-8 and `0` is slot 9 -- the Factorio convention, where the
 * key's printed digit is one-based and `0` means "the tenth". Returns null for
 * anything else.
 */
export function slotForDigit(key: string): number | null {
  if (key === '0') return KEYED_SLOTS - 1;
  if (key >= '1' && key <= '9') return Number(key) - 1;
  return null;
}

/**
 * The swatch `steps` places from `from`, wrapping at both ends.
 *
 * ## Wraps, and over the VISIBLE range only
 *
 * Scrolling is a continuous gesture with no natural stop, so clamping would
 * make the ends feel broken -- the wheel keeps turning and nothing happens.
 * Wrapping means every swatch is reachable from every other one without
 * reversing, which is what a scroll through a strip should do.
 *
 * `visible` rather than `SLOT_COUNT`, because the hidden slots have no buttons:
 * scrolling into slot 35 while the bar shows thirty would move the selection
 * somewhere the user cannot see it, which looks exactly like the scroll having
 * skipped. Capacity is unaffected either way -- see the header.
 *
 * Guarded against a non-positive `visible` so a caller that has not yet applied
 * a count cannot produce a NaN or divide by zero; the palette always shows at
 * least `MIN_VISIBLE_COUNT` in practice.
 */
export function cycleSlot(from: number, steps: number, visible: number): number {
  const count = Math.max(1, Math.min(SLOT_COUNT, Math.trunc(visible)));
  // `% count` twice: JS `%` keeps the sign of the dividend, so a negative step
  // from slot 0 would land negative without the second pass.
  return (((from + steps) % count) + count) % count;
}

/** The digit printed on a swatch, or empty past the tenth. */
export function keyLabel(slot: number): string {
  if (slot < 0 || slot >= KEYED_SLOTS) return '';
  return slot === KEYED_SLOTS - 1 ? '0' : String(slot + 1);
}

export class Palette {
  private readonly slots: PaletteSlot[] = Array.from({ length: SLOT_COUNT }, () => EMPTY_SLOT);
  /** Replacement counter per swatch. See `set` and `generationOf`. */
  private readonly generations: number[] = Array.from({ length: SLOT_COUNT }, () => 0);

  /**
   * A render colour per slot, for Color By Swatch.
   *
   * ## Why this is parallel to `slots` rather than a field on `PaletteSlot`
   *
   * A colour OUTLIVES the material in its slot. Loading a different config into
   * swatch 7 replaces what it paints, but "swatch 7 is the pink one" is a
   * property of the slot the author arranged, not of the config that happens to
   * be sitting in it -- and `set` would otherwise reset the colour on every
   * right-click load, which is exactly when an author is filling a palette they
   * have already coloured.
   *
   * FULL LENGTH, like `slots`, so a slot index addresses both without a bounds
   * check. Seeded with the spaced defaults so a palette that has never been
   * coloured still renders as distinguishable materials rather than as forty
   * identical reds.
   */
  private readonly colors: SwatchColor[] = defaultSwatchColors(SLOT_COUNT);

  /** The flat index of the selected swatch. */
  private _selected = 0;

  /** How many swatches the bar draws. Capacity is unaffected -- see the header. */
  private _visibleCount = DEFAULT_VISIBLE_COUNT;

  get selected(): number {
    return this._selected;
  }

  get visibleCount(): number {
    return this._visibleCount;
  }

  /**
   * Set how many swatches are DRAWN.
   *
   * Does not touch storage, the upload, or any particle. If the selection falls
   * off the end of the shortened bar it moves to the last visible swatch --
   * otherwise the selected swatch would be one nobody can see or click back to.
   */
  setVisibleCount(value: number): void {
    this._visibleCount = clampVisibleCount(value);
    if (this._selected >= this._visibleCount) this._selected = this._visibleCount - 1;
  }

  /** The master slot's config, which governs the world. Null if unset. */
  get master(): PaletteSlot {
    return this.slots[MASTER_SLOT] ?? EMPTY_SLOT;
  }

  at(slot: number): PaletteSlot {
    return this.slots[slot] ?? EMPTY_SLOT;
  }

  /** Every slot, in storage order. The UI decides how many to lay out. */
  all(): readonly PaletteSlot[] {
    return this.slots;
  }

  /**
   * The first swatch holding no config, or null when every one is full.
   *
   * SEARCHES THE VISIBLE RANGE ONLY. Filling a slot the user cannot see would
   * look exactly like the paste having failed. The master is skipped as well:
   * it is seeded at startup and is never empty in practice, but if it ever were,
   * quietly making a pasted config govern the world's trail settings is not what
   * "put this somewhere free" asked for.
   *
   * Drives Shift+V -- see `main.ts`.
   */
  firstEmpty(): number | null {
    for (let slot = 0; slot < this._visibleCount; slot++) {
      if (slot === MASTER_SLOT) continue;
      if (this.slots[slot]?.config == null) return slot;
    }
    return null;
  }

  /**
   * Replace a swatch's contents. Bumps its generation.
   *
   * ## What the generation is for
   *
   * The Config tab binds sliders to a COPY of a swatch's settings. Loading a
   * file into that swatch must throw those sliders away and show the file's
   * values -- "right-click load always overrides these settings and sets things
   * back to the saved config's". Comparing configs by identity would not do it
   * (an edit also produces a new object), and comparing by value would be both
   * expensive and wrong once an edit happens to restore a saved value.
   *
   * A counter is unambiguous: it moves on every replacement and on nothing else.
   */
  set(slot: number, entry: PaletteSlot): void {
    if (slot < 0 || slot >= SLOT_COUNT) return;
    this.slots[slot] = entry;
    this.generations[slot] = (this.generations[slot] ?? 0) + 1;
  }

  /**
   * Update a swatch's settings WITHOUT bumping its generation.
   *
   * The Config tab's own edits come back through here. Bumping would make the
   * tab rebuild itself on every slider frame, which resets the drag.
   */
  edit(slot: number, config: SimulationConfig, world: WorldSettings): void {
    if (slot < 0 || slot >= SLOT_COUNT) return;
    const current = this.slots[slot];
    if (current === undefined || current.config === null) return;
    this.slots[slot] = { ...current, config, world };
  }

  /** How many times this swatch's contents have been REPLACED. See `set`. */
  generationOf(slot: number): number {
    return this.generations[slot] ?? 0;
  }

  /** This swatch's render colour. Always defined -- see `colors`. */
  colorOf(slot: number): SwatchColor {
    return this.colors[slot] ?? defaultSwatchColor(slot);
  }

  /**
   * Set a swatch's render colour.
   *
   * DOES NOT BUMP THE GENERATION. A colour is a display property and the Config
   * tab shows none of it, so rebuilding that tab on every drag of the picker
   * would reset the gesture -- the same reason `edit` does not bump either.
   */
  setColor(slot: number, color: SwatchColor): void {
    if (slot < 0 || slot >= SLOT_COUNT) return;
    this.colors[slot] = color;
  }

  /**
   * Every slot's colour, for the render uniform.
   *
   * FULL LENGTH and in slot order, for the same reason `configsForUpload` is:
   * a slot's index in this array is the `config_index` the shader looks it up
   * by, so compacting or shortening it would colour every material above the
   * cut as its neighbour.
   */
  colorsForUpload(): readonly SwatchColor[] {
    return this.colors;
  }

  /**
   * Every slot's full appearance -- its colour AND its two hue coefficients.
   *
   * ## Why the join happens here
   *
   * The colour is the SLOT's, stored beside it and outliving whatever config
   * sits in it (see `colors`). Color Sensitivity and Color Offset are the
   * CONFIG's, saved and shared with it like every other setting. The renderer
   * needs both against one index, and this is the only object that holds both
   * halves -- doing it in the orchestrator would mean reaching into the
   * palette's two arrays from outside and getting the pairing right there
   * instead.
   *
   * FULL LENGTH and in slot order, exactly as `colorsForUpload` is, and for the
   * same reason: the index IS the `config_index`.
   *
   * AN EMPTY SLOT CONTRIBUTES ZEROES for both coefficients, which renders its
   * particles at a flat hue 0. Nothing is ever painted from an empty slot, so
   * this is unreachable -- and it is the same stance `configsForUpload` takes
   * about slots nothing points at. The fallback is deliberately NOT the
   * master's: a real number from an unrelated config would look like a material
   * that is nearly working rather than one that was never loaded.
   */
  appearanceForUpload(): readonly SwatchAppearance[] {
    return this.colors.map((color, slot) => {
      const config = this.slots[slot]?.config ?? null;
      return {
        hue: color.hue,
        saturation: color.saturation,
        colorSensitivity: config?.colorSensitivity ?? 0,
        colorOffset: config?.colorOffset ?? 0,
      };
    });
  }

  /**
   * How far cohort numbers and slot numbers run among the loaded slots, for the
   * Light view signals that are one or the other.
   */
  extent(): { readonly cohorts: number; readonly configs: number } {
    let cohorts = 1;
    let configs = 1;
    this.slots.forEach((slot, i) => {
      if (slot.config === null) return;
      cohorts = Math.max(cohorts, slot.config.cohorts);
      configs = i + 1;
    });
    return { cohorts, configs };
  }

  /**
   * Empty a swatch. The load menu's "None".
   *
   * REFUSES THE MASTER, which is the rule the menu enforces by hiding the
   * option: the scene needs one authored answer about trail persistence and
   * boundary, and the master is where it comes from. Guarded here as well so
   * the invariant does not depend on the menu being the only caller.
   */
  clear(slot: number): void {
    if (slot === MASTER_SLOT) return;
    this.set(slot, EMPTY_SLOT);
  }

  /**
   * Set or clear a swatch's icon. Null puts the flat colour back.
   *
   * DOES NOT BUMP THE GENERATION, for the reason `setColor` gives: the Config
   * tab shows nothing of it. Refused on an empty swatch -- there is no material
   * to picture, and the next load would drop it anyway.
   */
  setIcon(slot: number, icon: string | null): void {
    const current = this.slots[slot];
    if (current === undefined || current.config === null) return;
    const { icon: _old, ...rest } = current;
    this.slots[slot] = icon === null ? rest : { ...rest, icon };
  }

  /** Select a flat slot index -- what clicking a swatch does. */
  select(slot: number): void {
    if (slot < 0 || slot >= SLOT_COUNT) return;
    this._selected = slot;
  }

  /**
   * The configs to upload, as a dense array indexed by slot.
   *
   * EVERY SLOT GETS AN ENTRY, empty ones and invisible ones included, so that a
   * slot's index in this array is its `config_index` on the GPU. Compacting --
   * or shortening this to the visible count -- would renumber the live slots and
   * silently repoint every particle already painted from a slot above the cut.
   *
   * Empty slots are filled with the master's config as a harmless stand-in --
   * nothing points at them, since a particle can only be painted from a slot the
   * user has loaded. A zeroed config would be worse: an all-zero rule is the
   * "generate a random rule" sentinel, so an empty slot would become a real
   * species the moment anything did point at it.
   */
  configsForUpload(fallback: SimulationConfig): readonly SimulationConfig[] {
    return this.slots.map((s) => s.config ?? fallback);
  }

  /** Whether any swatch holds a config. */
  get isEmpty(): boolean {
    return this.slots.every((s) => s.config === null);
  }
}
