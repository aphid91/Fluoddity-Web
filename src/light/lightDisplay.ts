/**
 * The exposure, tone curve and bloom a view is shown with.
 *
 * Light view has its own, so tuning one renderer leaves the other alone. They are
 * swapped in here, under the ordinary names, and the assembler never knows.
 */

import type { DisplayPreferences, Preferences } from '../prefs/preferences.ts';
import type { LightField } from './lightPresets.ts';
import type { CameraMode } from '../camera/cameraState.ts';

/** The Display settings that do nothing while Light view is showing. */
export const REPLACED_BY_LIGHT: ReadonlySet<string> = new Set([
  'brightness',
  'tonemapSoftness',
  'bloomEnabled',
  'bloomThreshold',
  'bloomIntensity',
  'bloomRadius',
] satisfies readonly (keyof DisplayPreferences)[]);

/** ... and the Light settings that do their work instead. The solve reads none of them. */
export const LIGHT_DISPLAY_FIELDS: ReadonlySet<string> = new Set([
  'lightBrightness',
  'lightTonemapSoftness',
  'lightBloom',
  'lightBloomThreshold',
  'lightBloomRadius',
] satisfies readonly LightField[]);

export function displayFor(prefs: Preferences, mode: CameraMode): DisplayPreferences {
  if (mode !== 'light') return prefs;
  return {
    physicsSteps: prefs.physicsSteps,
    motionBlurSamples: prefs.motionBlurSamples,
    fieldOpacity: prefs.fieldOpacity,
    brightness: prefs.lightBrightness,
    tonemapSoftness: prefs.lightTonemapSoftness,
    bloomEnabled: prefs.lightBloom > 0,
    bloomIntensity: prefs.lightBloom,
    bloomThreshold: prefs.lightBloomThreshold,
    bloomRadius: prefs.lightBloomRadius,
  };
}
