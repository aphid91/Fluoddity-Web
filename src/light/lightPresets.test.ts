import { DRIFTS, driftLight } from './lightDrift.ts';
import { LIGHT_DISPLAY_FIELDS } from './lightDisplay.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_PREFERENCES, PREFERENCE_KEYS, coerce } from '../prefs/preferences.ts';
import {
  BUILT_IN_PRESETS,
  CUSTOM_NAME,
  LIGHT_FIELDS,
  LIGHT_PRESETS_KEY,
  LightPresets,
  isUsableName,
  lightFieldsOf,
  loadLightPresets,
} from './lightPresets.ts';
import { lightSettingsFrom } from './lightUniforms.ts';
import { SETTINGS } from '../ui/settingsSpec.ts';

function fakeStorage(initial?: string) {
  const data = new Map<string, string>();
  if (initial !== undefined) data.set(LIGHT_PRESETS_KEY, initial);
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}
const OURS = BUILT_IN_PRESETS.map((p) => p.name);
const NOW = { ...lightFieldsOf(DEFAULT_PREFERENCES), lightHaze: 0.77, lightQuality: 2 };

test('a preset holds every Light setting there is', () => {
  assert.equal(LIGHT_FIELDS.length, Object.keys(lightSettingsFrom(DEFAULT_PREFERENCES)).length + LIGHT_DISPLAY_FIELDS.size + DRIFTS.length);
  const inGroup = SETTINGS.filter((s) => s.group.startsWith('Light')).map((s) => s.field);
  assert.deepEqual([...LIGHT_FIELDS].sort(), inGroup.sort());
  assert.ok(LIGHT_FIELDS.every((k) => PREFERENCE_KEYS.includes(k)));
});

test('built-in presets are complete but for quality, and in range', () => {
  for (const { name, settings } of BUILT_IN_PRESETS) {
    assert.equal(settings.lightQuality, undefined, name);
    assert.equal(settings.lightAlternate, undefined, name);
    for (const field of LIGHT_FIELDS) {
      if (field === 'lightQuality' || field === 'lightAlternate') continue;
      const value = settings[field];
      const spec = SETTINGS.find((s) => s.field === field)!;
      assert.ok(value !== undefined && value >= spec.lo && value <= spec.hi, `${name} ${field}`);
      assert.equal(coerce(field, value), value, `${name} ${field}`);
    }
  }
});

test('presets saved before bands existed look as they did', () => {
  const [old] = loadLightPresets(
    fakeStorage('[{"name":"Old","settings":{"lightLamps":1,"lightGlow":0.5,"lightHaze":0.2}}]'),
  );
  assert.equal(old?.settings.lightSignal, 1);
  assert.equal(old?.settings.lightRatio, 0.25);
  assert.equal(old?.settings.lightHaze, 0.2);
  assert.equal(old?.settings.lightSensitivity, 1);
});

test('settings stored before today’s are the same colour, and still nobody’s Custom', () => {
  const old = { lightTintHue: 0.08, lightTintSaturation: 0.8, lightCrossfire: 0.35 };
  const [preset] = loadLightPresets(fakeStorage(JSON.stringify([{ name: 'Old', settings: old }])));
  assert.equal(new LightPresets(fakeStorage()).nameOf(preset!.settings), 'Default');
  assert.equal('lightCrossfire' in preset!.settings, false);
});

test('what is saved is there after a reload, quality included', () => {
  const storage = fakeStorage();
  assert.ok(new LightPresets(storage).save('  My   look ', NOW));
  const again = new LightPresets(storage);
  assert.deepEqual(again.names(), [...OURS, 'My look']);
  assert.deepEqual(again.pick('My look'), NOW);
  assert.equal(again.nameOf(NOW), 'My look');
});

test('saving under the same name replaces, whatever its capitals', () => {
  const presets = new LightPresets(fakeStorage());
  presets.save('Mine', NOW);
  presets.save('mine', { ...NOW, lightHaze: 0.1 });
  assert.deepEqual(presets.names(), [...OURS, 'mine']);
  assert.equal(presets.pick('mine')?.lightHaze, 0.1);
});

test('built-in names, Custom and nothing at all cannot be saved under', () => {
  for (const name of ['', '   ', 'default', 'AMBER', CUSTOM_NAME]) {
    assert.equal(isUsableName(name), false, name);
    assert.equal(new LightPresets(fakeStorage()).save(name, NOW), false, name);
  }
});

test('deleting removes that one, for good', () => {
  const storage = fakeStorage();
  const presets = new LightPresets(storage);
  presets.save('A', NOW);
  presets.save('B', NOW);
  assert.ok(presets.delete('A'));
  assert.equal(presets.isOwn('A'), false);
  assert.deepEqual(new LightPresets(storage).names(), [...OURS, 'B']);
});

test('the name follows the settings, and a built-in ignores quality', () => {
  const presets = new LightPresets(fakeStorage());
  const defaults = lightFieldsOf(DEFAULT_PREFERENCES);
  assert.equal(presets.nameOf(defaults), 'Default');
  assert.equal(presets.nameOf({ ...defaults, lightQuality: 3 }), 'Default');
  assert.equal(presets.nameOf({ ...defaults, lightRatio: 0.41 }), CUSTOM_NAME);
});

test('of two equal presets, the one picked is the one shown', () => {
  const presets = new LightPresets(fakeStorage());
  presets.save('A', NOW);
  presets.save('B', NOW);
  presets.pick('A');
  assert.equal(presets.nameOf(NOW), 'A');
  presets.pick('B');
  assert.equal(presets.nameOf(NOW), 'B');
});

test('two tabs do not lose each other’s presets', () => {
  const storage = fakeStorage();
  const one = new LightPresets(storage);
  const two = new LightPresets(storage);
  one.save('One', NOW);
  two.save('Two', NOW);
  assert.deepEqual(two.names(), [...OURS, 'One', 'Two']);
});

test('bad storage loses at most the bad part', () => {
  for (const text of ['{', '3', 'null', '{"a":1}', '[null, 4, {"name": 3}]']) {
    assert.deepEqual(loadLightPresets(fakeStorage(text)), [], text);
  }
  const [kept, ...rest] = loadLightPresets(
    fakeStorage('[{"name":"Old","settings":{"lightRatio":0.9,"lightHaze":"x","nope":1}}]'),
  );
  assert.deepEqual(rest, []);
  assert.equal(kept?.settings.lightRatio, 0.9);
  assert.equal(kept?.settings.lightHaze, DEFAULT_PREFERENCES.lightHaze);
  assert.equal('nope' in kept!.settings, false);
});

test('a browser that will not store says so instead of pretending', () => {
  const full = { getItem: () => null, setItem: () => { throw new Error('full'); } };
  for (const storage of [null, full]) {
    const presets = new LightPresets(storage);
    assert.equal(presets.save('Mine', NOW), false);
    assert.deepEqual(presets.names(), OURS);
  }
});

test('a drifting preset keeps its name as it drifts', () => {
  const presets = new LightPresets(fakeStorage());
  const prefs = { ...DEFAULT_PREFERENCES, ...presets.pick('Kaleidoscope')! };
  const later = lightFieldsOf(driftLight(prefs, 2));
  assert.notEqual(later.lightOffset, prefs.lightOffset);
  assert.equal(presets.nameOf(later), 'Kaleidoscope');
  assert.equal(presets.nameOf({ ...later, lightDrift: 0 }), CUSTOM_NAME);
  const still = lightFieldsOf(DEFAULT_PREFERENCES);
  assert.equal(presets.nameOf({ ...still, lightOffset: 0.3 }), CUSTOM_NAME);
});

test('fog from before it had a level-off keeps the one it had', () => {
  const load = (settings: object) =>
    loadLightPresets(fakeStorage(JSON.stringify([{ name: 'Old', settings }])))[0]!.settings;
  assert.equal(load({ lightFog: 1.5 }).lightFogLimit, 15);
  assert.equal(load({ lightFog: 1.5, lightFogLimit: 2 }).lightFogLimit, 2);
  assert.equal(load({ lightFog: 0 }).lightFogLimit, DEFAULT_PREFERENCES.lightFogLimit);
});
