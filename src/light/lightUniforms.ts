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
  /** Signed: bands per second that Offset moves by itself. */
  readonly drift: number;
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
  /** How dense particles are to light: what each gives off, gives back and stops. */
  readonly shadows: number;
  /** How much of the light that is not given back they stop, 1 being ordinary. */
  readonly absorption: number;
  /** Coloured Absorption: how much sooner it stops the colours it stops most. 0 is off. */
  readonly filter: number;
  /** The colour that gets through particles best, and through haze. 0xRRGGBB. */
  readonly filterColor: number;
  readonly hazeColor: number;
  /** 0..1: how far lit air shows only where there are particles. */
  readonly smoke: number;
  /** 0..1: how much of the last frame's lamps and shadows linger. */
  readonly afterglow: number;
  /** An index into `DROPDOWN_MODES.lightQuality`; see `resolutionFor`. */
  readonly quality: number;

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
  /** In turns a minute. */
  readonly barOrbit: number;
  readonly sun: number;
  readonly sunColor: number;
  readonly sunAngle: number;
  /** Degrees from the middle of its disc to its edge. */
  readonly sunSoftness: number;
  readonly sunOrbit: number;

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
    drift: prefs.lightDrift,
    ratio: prefs.lightRatio,
    softness: prefs.lightSoftness,
    unlitGlow: prefs.lightUnlitGlow,
    headlights: prefs.lightHeadlights,
    strength: prefs.lightStrength,
    air: prefs.lightAir,
    haze: prefs.lightHaze,
    shadows: prefs.lightShadows,
    absorption: prefs.lightAbsorption,
    filter: prefs.lightFilter,
    filterColor: prefs.lightFilterColor,
    hazeColor: prefs.lightHazeColor,
    smoke: prefs.lightSmoke,
    afterglow: prefs.lightAfterglow,
    quality: prefs.lightQuality,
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
    barOrbit: prefs.lightBarOrbit,
    sun: prefs.lightSun,
    sunColor: prefs.lightSunColor,
    sunAngle: prefs.lightSunAngle,
    sunSoftness: prefs.lightSunSoftness,
    sunOrbit: prefs.lightSunOrbit,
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
 *   swatches   : vec4f[40]  offset 208
 *   haze_rgb   : vec4f      offset 848
 *   stop_rgb   : vec4f      offset 864
 */
const COLORED_OFFSET = 208 + CAM_BRUSH_SWATCH_COUNT * 16;
export const LIGHT_UNIFORM_SIZE = COLORED_OFFSET + 32;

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

/**
 * How much light particles stop, against their density. Light that is stopped was
 * either absorbed or is given back, and only the first is Absorption's to change:
 * at 0 particles still stop in proportion to Bounce Light. Were they to give back
 * more than they stop, bouncing light would grow for ever.
 */
export function particleExtinction(absorption: number, bounce: number): number {
  return bounce + (1 - bounce) * absorption;
}

/**
 * How many times ordinary each channel is absorbed, by something this colour gets
 * through best. Never under 1: the brightest channel is stopped as if there were no
 * colour, so white and grey change nothing, and no channel is stopped by less than
 * is given back.
 */
export function absorptionOf(color: number, strength: number): readonly [number, number, number] {
  const rgb = rgbOf(color);
  const most = Math.max(...rgb);
  const [r, g, b] = rgb.map((v) => 1 + strength * (most === 0 ? 0 : 1 - v / most));
  return [r!, g!, b!];
}

/** The static lights, in colour and in brightness. */
export function staticLights(settings: LightSettings): {
  readonly bar: readonly [number, number, number];
  readonly sun: readonly [number, number, number];
} {
  const lit = (color: number, by: number): readonly [number, number, number] => {
    const [r, g, b] = rgbOf(color);
    return [r * by, g * by, b * by];
  };
  return {
    bar: lit(settings.barColor, FULL_BAR * settings.bar),
    sun: lit(settings.sunColor, settings.sun),
  };
}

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
 * Radians of hue per world unit travelled along a trail of average strength, at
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

/** How much of each frame's population goes into the ranks and the average trail. */
const POPULATION = 0.04;

/**
 * A fraction taken up per displayed frame, as the fraction for each of `solves`
 * equal steps that add up to it. So lighting every motion-blur sample leaves
 * Afterglow, and the other averages, lasting as long as they did.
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
  /** How far Drift has carried the bands by now, on top of Offset. */
  readonly drifted: number;
  /** Whether time is passing: see `LightFrame.running`. */
  readonly running: boolean;
  /** How many times the light is solved in this displayed frame. */
  readonly solves: number;
}

export function packLightUniforms(inputs: LightUniformInputs): ArrayBuffer {
  const { view, grid, settings, solves } = inputs;
  const buffer = new ArrayBuffer(LIGHT_UNIFORM_SIZE);
  const f32 = new Float32Array(buffer);
  const i32 = new Int32Array(buffer);

  writeView(f32, view);
  f32[7] = perSolve(POPULATION, solves);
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
  const [halfWidth, halfHeight] = worldHalfExtent(view.canvasSize);
  const drag = FULL_HUE_DRAG * settings.hueDrag;
  f32.set(
    [
      (drag * 2 * halfWidth) / grid.width,
      (drag * 2 * halfHeight) / grid.height,
      settings.wallGlow,
      SPRITE_SIZE * settings.size,
    ],
    16,
  );
  f32.set([settings.signal, settings.sensitivity, settings.signal2, settings.sensitivity2], 20);
  // The whole bands dropped, so that a drift left running for hours keeps its
  // precision.
  const offset = (settings.offset + inputs.drifted) % 1;
  f32.set([offset, settings.ratio, settings.softness, settings.unlitGlow], 24);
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
  const { bar, sun } = staticLights(settings);
  f32.set(bar, 44);
  f32.set(sun, 48);
  f32[47] = particleExtinction(settings.absorption, settings.bounce);
  f32[51] = settings.smoke;
  writeSwatches(f32, 52, inputs.swatches);
  const { absorption, bounce, filter } = settings;
  f32.set(
    absorptionOf(settings.hazeColor, filter).map((v) => v * hazeDensity(settings.haze)),
    COLORED_OFFSET / 4,
  );
  f32.set(
    absorptionOf(settings.filterColor, filter).map((v) => particleExtinction(v * absorption, bounce)),
    COLORED_OFFSET / 4 + 4,
  );
  return buffer;
}
