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
import { rgbOf } from './lightColor.ts';
import type { LightGrid } from './lightMath.ts';

/** What the user controls. Preferences, not part of a config. */
export interface LightSettings {
  // --- who glows: see "WHO GLOWS" in lightCommon.wgsl ---
  /** Indices into `DROPDOWN_MODES.lightSignal`. */
  readonly signal: number;
  readonly signal2: number;
  /** Signed: how many bands each signal is cut into. */
  readonly sensitivity: number;
  readonly sensitivity2: number;
  /** In bands. */
  readonly offset: number;
  /** 0..1: the lit fraction of each band. */
  readonly ratio: number;
  /** 0..1: from bands with hard edges to ones that only swell and fade. */
  readonly softness: number;
  /** 0..1: how much the others glow all the same. */
  readonly unlitGlow: number;

  /** -1..1: how far lamps shine the way they are heading, or if negative, behind. */
  readonly headlights: number;

  // --- the light ---
  /** How strong it is, 1 being ordinary. */
  readonly strength: number;
  /** 0..1 and beyond: how brightly lit air shows. */
  readonly air: number;
  /** How thick the air is, so how soon light fades. */
  readonly haze: number;
  /** How much light each particle stops. */
  readonly shadows: number;
  /** 0..1: how much of the last frame's lamps and shadows linger. */
  readonly afterglow: number;
  /** Trail Fog: its density in an ordinary trail, 0 being off. */
  readonly fog: number;
  /** The power of a trail's strength that it goes by, and the density it levels off at. */
  readonly fogResponse: number;
  readonly fogLimit: number;
  readonly fogGrain: number;
  readonly fogGlow: number;
  /** An index into `DROPDOWN_MODES.lightQuality`; see `resolutionFor`. */
  readonly quality: number;
  /** Index into the Alternate Sweeps dropdown, likewise. */
  readonly alternate: number;

  // --- colour ---
  /** Signed: how far the trail field turns the hue of light crossing it. */
  readonly hueDrag: number;
  /** In turns of the wheel: emitted light against the lamp's own hue. */
  readonly hueShift: number;
  /** The same for saturation, 1 being the lamp's own. */
  readonly saturation: number;
  /** 0..1: how far every particle's colour is pulled towards one. */
  readonly tint: number;
  /** 0xRRGGBB. */
  readonly tintColor: number;

  // --- light that is not from particles ---
  /** 0..1: how much of the light falling on matter it gives back. */
  readonly bounce: number;
  /** Each static light: brightness, 0 being off; colour, 0xRRGGBB; where, in degrees. */
  readonly bar: number;
  readonly barColor: number;
  readonly barAngle: number;
  /** 0..1: the share of the world's edge it covers. */
  readonly barSpan: number;
  readonly sun: number;
  readonly sunColor: number;
  readonly sunAngle: number;
  /** Degrees from the middle of its disc to its edge. */
  readonly sunSoftness: number;

  // --- surfaces ---
  /** Brightness of a lamp itself, and of matter with light on it; 1 is ordinary. */
  readonly lampBrightness: number;
  readonly bodyBrightness: number;
  /** 0..1: how much of its own colour matter keeps under coloured light. */
  readonly bodyColor: number;
  /** How large particles are drawn, 1 being as in Particles view. */
  readonly size: number;
  /** 0..1: how visible a particle is with no light on it. */
  readonly moonlight: number;
  /** 0..1: how opaque painted walls are. */
  readonly walls: number;
  /** How brightly they glow. */
  readonly wallGlow: number;
}

/** The settings as the app stores them. */
export function lightSettingsFrom(prefs: Preferences): LightSettings {
  return {
    signal: prefs.lightSignal,
    signal2: prefs.lightSignal2,
    sensitivity: prefs.lightSensitivity,
    sensitivity2: prefs.lightSensitivity2,
    offset: prefs.lightOffset,
    ratio: prefs.lightRatio,
    softness: prefs.lightSoftness,
    unlitGlow: prefs.lightUnlitGlow,
    headlights: prefs.lightHeadlights,
    strength: prefs.lightStrength,
    air: prefs.lightAir,
    haze: prefs.lightHaze,
    shadows: prefs.lightShadows,
    afterglow: prefs.lightAfterglow,
    fog: prefs.lightFog,
    fogResponse: prefs.lightFogResponse,
    fogLimit: prefs.lightFogLimit,
    fogGrain: prefs.lightFogGrain,
    fogGlow: prefs.lightFogGlow,
    quality: prefs.lightQuality,
    alternate: prefs.lightAlternate,
    hueDrag: prefs.lightHueDrag,
    hueShift: prefs.lightHueShift,
    saturation: prefs.lightSaturation,
    tint: prefs.lightTint,
    tintColor: prefs.lightTintColor,
    bounce: prefs.lightBounce,
    bar: prefs.lightBar,
    barColor: prefs.lightBarColor,
    barAngle: prefs.lightBarAngle,
    barSpan: prefs.lightBarSpan,
    sun: prefs.lightSun,
    sunColor: prefs.lightSunColor,
    sunAngle: prefs.lightSunAngle,
    sunSoftness: prefs.lightSunSoftness,
    lampBrightness: prefs.lightLampBrightness,
    bodyBrightness: prefs.lightBodyBrightness,
    bodyColor: prefs.lightBodyColor,
    size: prefs.lightSize,
    moonlight: prefs.lightMoonlight,
    walls: prefs.lightWalls,
    wallGlow: prefs.lightWallGlow,
  };
}

/** Whether going from one set of preferences to another changes the picture. */
export function lightSettingsDiffer(a: Preferences, b: Preferences): boolean {
  const before = lightSettingsFrom(a);
  const after = lightSettingsFrom(b);
  return (Object.keys(before) as (keyof LightSettings)[]).some((k) => before[k] !== after[k]);
}

/**
 * `LightUniforms` -- 880 bytes. What the lanes are is in lightCommon.wgsl.
 *
 *   canvas_res : vec4f      offset 0    the View block, as cameraUniforms.ts
 *   camera     : vec4f      offset 16
 *   grid       : vec4i      offset 32
 *   medium     : vec4f      offset 48
 *   look       : vec4f      offset 64
 *   signals    : vec4f      offset 80
 *   bands      : vec4f      offset 96
 *   light      : vec4f      offset 112
 *   matter     : vec4f      offset 128
 *   tint       : vec4f      offset 144
 *   finish     : vec4f      offset 160
 *   bar        : vec4f      offset 176
 *   sun        : vec4f      offset 192
 *   shift      : vec4f      offset 208
 *   fog        : vec4f      offset 224
 *   swatches   : vec4f[40]  offset 240
 */
/** Where `shift` is, which is written again before every jittered solve. */
export const LIGHT_SHIFT_OFFSET = 208;
export const LIGHT_UNIFORM_SIZE = 240 + CAM_BRUSH_SWATCH_COUNT * 16;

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

/** How brightly fog of density 1 shows the light in it: about as air does at its default. */
const FULL_FOG_GLOW = 0.35;

/** Extinction of a solid wall, per world unit: even a thin stroke is opaque. */
const FULL_WALL = 300;

/**
 * What one particle adds to the picture at ordinary brightness: a lamp in its
 * own colour, matter catching light, and at full Moonlight, matter that is not.
 */
const LAMP_ALPHA = 0.06;
const MATTER_ALPHA = 0.1;
const MOON_ALPHA = 0.01;

/** Moonlight while a cohort is selected: only it glows, and the rest stay in sight. */
const SELECTED_MOONLIGHT = 0.75;

/**
 * Radians of hue per world unit travelled along a trail of ordinary strength (`ORDINARY_TRAIL`), at
 * Hue Drag 1. Large because light mostly crosses trails that cancel: this leaves
 * it turned by a few radians after half a world.
 */
const FULL_HUE_DRAG = 25;

/**
 * The average cosine between a lamp's light and its heading, at full Headlights:
 * nearly six times ordinary brightness ahead and a sixth behind. Narrower than
 * the solver's eight directions can carry, and beams would jump between them.
 */
const FULL_BEAM = 0.7;

/**
 * The Bar's glow at brightness 1, against 1 for a world surrounded by glow. More,
 * because it covers only part of the way round.
 */
const FULL_BAR = 3;

/** How much of each frame's light goes into the slow average: about a second's. */
const MEMORY = 0.03;

/**
 * A fraction taken up per displayed frame, as the fraction for each of `solves`
 * equal steps that add up to it. So lighting every motion-blur sample leaves
 * Afterglow, and the memory of Light Received, lasting as long as they did.
 */
export function perSolve(perFrame: number, solves: number): number {
  return 1 - (1 - perFrame) ** (1 / solves);
}

export interface LightUniformInputs {
  readonly view: CameraView;
  readonly grid: LightGrid;
  readonly entityCount: number;
  readonly colorMode: number;
  /** The selected cohort, the only one to glow, or negative for none. */
  readonly highlightedCohort: number;
  readonly swatches: readonly SwatchAppearance[];
  readonly settings: LightSettings;
  /** See `LightFrame`. */
  readonly cohorts: number;
  readonly configs: number;
  /** Whether time is passing: see `LightFrame.running`. */
  readonly running: boolean;
  /** How many times the light is solved in this displayed frame. */
  readonly solves: number;
  /** The grid's place in this solve and in the last: `shift` in lightCommon.wgsl. */
  readonly shift: readonly [number, number, number, number];
  /** Whether what is moved off one side of the grid comes in at the other. */
  readonly comesRound: boolean;
}

/**
 * What the solve makes of trails, all in an ordinary one: radians of hue a pixel
 * step turns in x and in y, then the grain of Trail Fog; then what the shader's
 * `fog_density` takes.
 */
export function trailUniforms(
  settings: LightSettings,
  grid: LightGrid,
  canvasSize: readonly [number, number],
): readonly [x: number, y: number, ...fog: number[]] {
  const [halfWidth, halfHeight] = worldHalfExtent(canvasSize);
  const drag = FULL_HUE_DRAG * settings.hueDrag;
  return [
    (drag * 2 * halfWidth) / grid.width,
    (drag * 2 * halfHeight) / grid.height,
    settings.fogGrain,
    0,
    settings.fog,
    settings.fogResponse,
    settings.fogLimit,
    0,
  ];
}

export function packLightUniforms(inputs: LightUniformInputs): ArrayBuffer {
  const { view, grid, settings, solves } = inputs;
  const buffer = new ArrayBuffer(LIGHT_UNIFORM_SIZE);
  const f32 = new Float32Array(buffer);
  const i32 = new Int32Array(buffer);

  writeView(f32, view);
  i32.set([grid.width, grid.height, inputs.entityCount, inputs.colorMode], 8);
  f32.set(
    [
      hazeDensity(settings.haze),
      FULL_SHADOW * settings.shadows,
      // Cubed: glass is far thinner than stone.
      FULL_WALL * settings.walls ** 3,
      inputs.highlightedCohort,
    ],
    12,
  );
  f32.set(
    [
      Math.max(1, inputs.cohorts),
      Math.max(1, inputs.configs),
      settings.wallGlow,
      SPRITE_SIZE * settings.size,
    ],
    16,
  );
  f32.set([settings.signal, settings.sensitivity, settings.signal2, settings.sensitivity2], 20);
  f32.set([settings.offset, settings.ratio, settings.softness, settings.unlitGlow], 24);
  f32.set(
    [settings.strength, settings.air, 2 * Math.PI * settings.hueShift, settings.saturation],
    28,
  );
  f32.set(
    [
      LAMP_ALPHA * settings.lampBrightness,
      MATTER_ALPHA * settings.bodyBrightness,
      settings.bodyColor,
      MOON_ALPHA * (inputs.highlightedCohort >= 0 ? SELECTED_MOONLIGHT : settings.moonlight),
    ],
    32,
  );
  f32.set([...rgbOf(settings.tintColor), settings.tint], 36);
  f32.set(
    [
      perSolve(1 - settings.afterglow, solves),
      settings.bounce,
      inputs.running ? perSolve(MEMORY, solves) : 0,
      FULL_BEAM * settings.headlights,
    ],
    40,
  );
  f32.set(rgbOf(settings.barColor).map((v) => v * FULL_BAR * settings.bar), 44);
  f32.set(rgbOf(settings.sunColor).map((v) => v * settings.sun), 48);
  f32[47] = inputs.comesRound ? 1 : 0;
  f32.set(inputs.shift, LIGHT_SHIFT_OFFSET / 4);
  f32.set(
    [settings.fog, settings.fogResponse, settings.fogLimit, FULL_FOG_GLOW * settings.fogGlow],
    56,
  );
  writeSwatches(f32, 60, inputs.swatches);
  return buffer;
}
