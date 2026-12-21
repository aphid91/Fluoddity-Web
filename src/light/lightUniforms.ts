/**
 * Light view's settings, and the one uniform buffer they are packed into.
 *
 * The sliders are 0..1 (or signed, for Hue Drag) and this is the only place
 * that knows what a slider's end means in physical units. Same packing rules as
 * `camera/cameraUniforms.ts`, whose View block and appearance table it reuses.
 */

import { worldHalfExtent } from '../particleSystem/coords.ts';
import {
  CAM_BRUSH_SWATCH_COUNT,
  SPRITE_SIZE,
  type CameraView,
  type SwatchAppearance,
  writeSwatches,
  writeView,
} from '../camera/cameraUniforms.ts';
import type { Preferences } from '../prefs/preferences.ts';
import type { LightGrid } from './lightMath.ts';

/** What the user controls. Preferences, not part of a config. */
export interface LightSettings {
  /** An index into `DROPDOWN_MODES.lightLamps`: what decides who glows. */
  readonly lamps: number;
  /** 0..1: how many do. */
  readonly glow: number;
  /** Signed: how far the trail field turns the hue of light crossing it. */
  readonly hueDrag: number;
  /** 0..1: the threads where one lamp's light meets another's. */
  readonly crossfire: number;
  /** 0..1: how thick the air is, so how soon light fades and how much it shows. */
  readonly haze: number;
  /** 0..1: how much light each particle stops. */
  readonly shadows: number;
  /** 0..1: how brightly lit air shows. */
  readonly air: number;
  /** 0..1: how far every particle's colour is pulled towards one. */
  readonly tint: number;
  /** 0..1, round the wheel: which one. */
  readonly tintHue: number;
  /** 0..1: how pure a colour it is. */
  readonly tintSaturation: number;
  /** 0..1: how visible a particle is with no light on it. */
  readonly moonlight: number;
  /** An index into `DROPDOWN_MODES.lightQuality`; see `resolutionFor`. */
  readonly quality: number;
}

/** The settings as the app stores them. */
export function lightSettingsFrom(prefs: Preferences): LightSettings {
  return {
    lamps: prefs.lightLamps,
    glow: prefs.lightGlow,
    hueDrag: prefs.lightHueDrag,
    crossfire: prefs.lightCrossfire,
    haze: prefs.lightHaze,
    shadows: prefs.lightShadows,
    air: prefs.lightAir,
    tint: prefs.lightTint,
    tintHue: prefs.lightTintHue,
    tintSaturation: prefs.lightTintSaturation,
    moonlight: prefs.lightMoonlight,
    quality: prefs.lightQuality,
  };
}

/** Whether going from one set of preferences to another changes the picture. */
export function lightSettingsDiffer(a: Preferences, b: Preferences): boolean {
  const before = lightSettingsFrom(a);
  const after = lightSettingsFrom(b);
  return (Object.keys(before) as (keyof LightSettings)[]).some((k) => before[k] !== after[k]);
}

/**
 * `LightUniforms` -- 752 bytes.
 *
 *   canvas_res : vec4f      offset 0    the View block, as cameraUniforms.ts
 *   camera     : vec4f      offset 16
 *   grid       : vec4i      offset 32   width, height, entity count, color mode
 *   medium     : vec4f      offset 48   haze, shadow, glowing fraction, cohort
 *   look       : vec4f      offset 64   hue turn per pixel (xy), crossfire, sprite size
 *   style      : vec4f      offset 80   tint, its hue, who glows, air
 *   shade      : vec4f      offset 96   the tint's saturation, moonlight
 *   swatches   : vec4f[40]  offset 112
 */
export const LIGHT_UNIFORM_SIZE = 112 + CAM_BRUSH_SWATCH_COUNT * 16;

/**
 * Extinction of the air, per world unit. Never zero: in a Wrap world the haze
 * is what makes light that keeps going round eventually stop.
 */
export function hazeDensity(haze: number): number {
  return 0.15 + 3 * haze * haze;
}

/**
 * A particle's shadow in widths of itself, at full strength. Below 1 because a
 * population is hundreds of thousands: at 1 any cluster is a black wall, and
 * what looks best is light that gets some way into it.
 */
const FULL_SHADOW = 0.3;

/** The fraction of particles that glow. Squared: the first few matter most. */
export function glowingFraction(glow: number): number {
  return glow * glow;
}

/**
 * Radians of hue per world unit travelled along a trail of average strength, at
 * Hue Drag 1. Large because light mostly crosses trails that cancel: this leaves
 * it turned by a few radians after half a world.
 */
const FULL_HUE_DRAG = 25;

export interface LightUniformInputs {
  readonly view: CameraView;
  readonly grid: LightGrid;
  readonly entityCount: number;
  readonly colorMode: number;
  readonly highlightedCohort: number;
  readonly swatches: readonly SwatchAppearance[];
  readonly settings: LightSettings;
}

export function packLightUniforms(inputs: LightUniformInputs): ArrayBuffer {
  const { view, grid, settings } = inputs;
  const buffer = new ArrayBuffer(LIGHT_UNIFORM_SIZE);
  const f32 = new Float32Array(buffer);
  const i32 = new Int32Array(buffer);

  writeView(f32, view);
  i32.set([grid.width, grid.height, inputs.entityCount, inputs.colorMode], 8);
  f32.set(
    [
      hazeDensity(settings.haze),
      FULL_SHADOW * settings.shadows,
      glowingFraction(settings.glow),
      inputs.highlightedCohort,
    ],
    12,
  );
  const [halfWidth, halfHeight] = worldHalfExtent(view.canvasSize);
  const drag = FULL_HUE_DRAG * settings.hueDrag;
  f32.set(
    [
      (drag * 2 * halfWidth) / grid.width,
      (drag * 2 * halfHeight) / grid.height,
      settings.crossfire,
      SPRITE_SIZE,
    ],
    16,
  );
  f32.set([settings.tint, settings.tintHue, settings.lamps, settings.air], 20);
  f32.set([settings.tintSaturation, settings.moonlight, 0, 0], 24);
  writeSwatches(f32, 28, inputs.swatches);
  return buffer;
}
