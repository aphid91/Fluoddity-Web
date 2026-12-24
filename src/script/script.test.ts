import assert from 'node:assert/strict';
import test from 'node:test';

import { fromDocument, toDocument } from '../config/persistence.ts';
import { buildShareUrl, decodeShareLink } from '../config/shareLink.ts';
import { makeSimulationConfig, makeWorldSettings } from '../particleSystem/config.ts';
import { DEFAULT_PREFERENCES } from '../prefs/preferences.ts';
import { History } from '../project/history.ts';
import { type Project, adoptRule, editSelected, editWorld, makeProject } from '../project/project.ts';
import {
  NO_SCRIPTING,
  type Script,
  type ScriptEvent,
  type Stroke,
  isSmooth,
  lookOf,
  readField,
  withFields,
} from './script.ts';
import { parseScriptFile, readScripting, scriptFile, writeScripting } from './scriptDocument.ts';
import { scriptRows, withEnd, withRowAt, withoutRow } from './scriptEdit.ts';
import { SCRIPTS_KEY, ScriptLibrary } from './scriptLibrary.ts';
import { ScriptPlayer } from './scriptPlayer.ts';
import { ScriptRecorder, type Watched } from './scriptRecorder.ts';
import { CameraPath, Timeline } from './timeline.ts';

const RULE = Array.from({ length: 80 }, (_, i) => Math.fround(Math.sin(i + 1)));
const CONFIG = makeSimulationConfig({
  cohorts: 16, mutationSeed: 0.024925940576650873, sensorGain: 1, sensorAngle: 0.1,
  sensorDistance: 1, mutationScale: 0.2, globalForceMult: 1, drag: 0.1, strafePower: 0,
  axialForce: 1, lateralForce: 1, hazardRate: 0,
}, { rule: RULE });
const PROJECT = makeProject({ configs: [CONFIG], world: makeWorldSettings(), name: 'P' });
const NONE = { smoothCamera: 0, smoothSliders: 0, smoothRate: 0 };
const NOW: Watched = {
  project: PROJECT,
  prefs: { ...DEFAULT_PREFERENCES, physicsSteps: 4 },
  cam: { x: 0, y: 0, zoom: 1 },
  view: 'particles',
  cohort: -1,
};
const STROKE: Stroke = {
  layer: 'walls', uv: [0.5, 0.5], from: [0.4, 0.5], erase: false,
  size: 0.01, power: 2, mode: 'diverge', angle: 0, gain: 1,
};

function script(events: ScriptEvent[], end: number, start: Partial<Script['start']> = {}): Script {
  return {
    start: { cam: NOW.cam, rate: 4, values: {}, field: [], ...start },
    look: lookOf(NOW.prefs, 'particles'),
    events,
    end,
  };
}

/** Play it all, a frame at a time, and say what reached which tick. */
function run(s: Script, live = NOW, speed = 1, smoothing = NONE) {
  const player = new ScriptPlayer(s, live, smoothing, speed);
  const seen: [number, string][] = [];
  let tick = 0;
  let frames = 0;
  while (!player.finished) {
    for (const segment of player.advance(1).segments) {
      for (const e of segment.events) seen.push([tick, e.k]);
      player.apply(segment.events);
      tick += segment.steps;
    }
    assert.equal(tick, player.tick, 'the segments cover the frame');
    assert.ok(++frames < 100_000);
  }
  return { player, seen, frames };
}

test('what was recorded is played back to the same state at the same steps', () => {
  const recorder = new ScriptRecorder(NOW, []);
  const child = adoptRule(PROJECT, RULE.map((v) => Math.fround(v * 2)));
  const states: Watched[] = [NOW];
  const at = (change: Partial<Watched>): void => {
    states.push({ ...states.at(-1)!, ...change });
  };
  at({ project: editSelected(PROJECT, 'mutationScale', 0.4) });
  at({ prefs: { ...NOW.prefs, lightHaze: 2, lightQuality: 3 } });
  at({ project: child, cohort: 3 });
  at({ project: editWorld(child, 'trailPersistence', 0.5), view: 'light' });
  states.forEach((state, i) => {
    recorder.observe(state, i * 16);
    if (i === 3) recorder.reset();
    recorder.advance(4, null);
  });
  const recorded = recorder.finish();
  assert.equal(recorded.end, 20);
  assert.equal(recorded.start.values['c0.mutationScale'], 0.2);

  const { player, seen } = run(recorded);
  const last = states.at(-1)!;
  assert.deepEqual(player.settings.project, last.project);
  assert.equal(player.settings.prefs.lightHaze, 2);
  assert.equal(player.settings.prefs.lightQuality, DEFAULT_PREFERENCES.lightQuality, 'the viewer’s');
  assert.deepEqual(seen.find(([, k]) => k === 'reset'), [12, 'reset']);
  assert.deepEqual(seen.find(([, k]) => k === 'view'), [16, 'view']);
});

test('at any speed an event lands before the same step', () => {
  const events: ScriptEvent[] = [3, 7, 7, 21, 40].map((t) => ({ t, k: 'reset' }));
  const want = events.map((e) => [e.t, 'reset']);
  for (const speed of [0.1, 1, 3.7, 16]) {
    assert.deepEqual(run(script(events, 50), NOW, speed).seen, want, String(speed));
  }
  assert.ok(run(script(events, 480), NOW, 2).frames < run(script(events, 480)).frames);
});

test('a project edited since is played with the edits, but for what the script sets', () => {
  const s = script(
    [{ t: 4, k: 'set', f: 'c0.mutationScale', v: 0.9 }], 8,
    { values: { 'c0.mutationScale': 0.2 } },
  );
  const edited = editSelected(editSelected(PROJECT, 'drag', 0.7), 'mutationScale', 0.5);
  const player = new ScriptPlayer(s, { ...NOW, project: edited }, NONE, 1);
  assert.equal(readField(player.settings, 'c0.drag'), 0.7);
  assert.equal(readField(player.settings, 'c0.mutationScale'), 0.2);
  player.apply(s.events);
  player.rewind();
  assert.equal(readField(player.settings, 'c0.mutationScale'), 0.2, 'a loop starts over');
});

test('untouched settings keep their identity', () => {
  assert.equal(withFields(NOW, [['c0.drag', 0.1], ['c9.drag', 1], ['nonsense', 1]]).project, PROJECT);
  assert.equal(withFields(NOW, [['c0.drag', 0.2]]).prefs, NOW.prefs);
});

test('speeding up starts at its tick, and slowing down is over by its tick', () => {
  const s = script([{ t: 480, k: 'rate', rate: 16 }, { t: 4800, k: 'rate', rate: 4 }], 6000);
  const eased = new Timeline(s, 1, 1);
  const rate = (tick: number): number => eased.stepsAt(eased.secAt(tick));
  assert.ok(Math.abs(rate(479) - 4) < 0.01);
  assert.ok(rate(700) > 4 && rate(700) < 16);
  assert.ok(Math.abs(rate(3000) - 16) < 0.01);
  assert.ok(rate(4700) < 15);
  assert.ok(Math.abs(rate(4801) - 4) < 0.05);
  const sharp = new Timeline(s, 0, 1);
  assert.ok(Math.abs(sharp.secAt(480) - 2) < 0.01, '480 steps at 4 a frame');
  for (const t of [0, 100, 481, 4000, 7000]) {
    assert.ok(Math.abs(sharp.tickAt(sharp.secAt(t)) - t) < 1e-6);
  }
});

test('the camera passes where it was recorded, and a cut becomes a glide', () => {
  const s = script([
    { t: 240, k: 'cam', x: 0, y: 0, zoom: 1 },
    { t: 240, k: 'cam', x: 1, y: 0, zoom: 4 },
  ], 960);
  const timeline = new Timeline(s, 0, 1);
  const raw = new CameraPath(s, timeline, 0);
  assert.deepEqual(raw.at(0.99), { x: 0, y: 0, zoom: 1 });
  assert.equal(raw.at(1.01).x, 1);
  const smooth = new CameraPath(s, timeline, 1);
  const middle = smooth.at(1);
  assert.ok(middle.x > 0.3 && middle.x < 0.7 && middle.zoom > 1.5 && middle.zoom < 2.7);
  assert.ok(Math.abs(smooth.at(3).x - 1) < 0.02);
});

test('a camera at rest does not drift towards its next move', () => {
  const recorder = new ScriptRecorder(NOW, []);
  for (let i = 0; i <= 100; i++) {
    recorder.observe({ ...NOW, cam: { x: i < 90 ? 0 : (i - 89) / 10, y: 0, zoom: 1 } }, i * 16);
    recorder.advance(4, null);
  }
  const s = recorder.finish();
  const path = new CameraPath(s, new Timeline(s, 0, 1), 0);
  assert.equal(path.at(80 / 60).x, 0);
  assert.ok(Math.abs(path.at(100 / 60).x - 1.1) < 1e-9, 'the last place is always taken');
});

test('sliders glide, but not into or out of a new behavior', () => {
  const s = script([
    { t: 240, k: 'set', f: 'c0.drag', v: 0.5 },
    { t: 960, k: 'set', f: 'c0.drag', v: 0.9, jump: true },
    { t: 960, k: 'set', f: 'c0.cohorts', v: 4, jump: true },
  ], 1200, { values: { 'c0.drag': 0.1, 'c0.cohorts': 16 } });
  const player = new ScriptPlayer(s, NOW, { ...NONE, smoothSliders: 1 }, 1);
  const values: number[] = [];
  while (!player.finished) {
    for (const { events } of player.advance(1).segments) player.apply(events);
    values.push(readField(player.settings, 'c0.drag') as number);
  }
  assert.ok(values[59]! > 0.2 && values[59]! < 0.4, 'halfway at its tick');
  assert.ok(Math.abs(values[235]! - 0.5) < 0.01, 'no hint of the jump before it');
  assert.equal(values[245], 0.9);
  assert.ok(isSmooth('p.lightHaze') && !isSmooth('c0.cohorts') && !isSmooth('c0.mutationSeed'));
});

test('drift is replayed and not written down, and stops where it stopped', () => {
  const lit = (change: object): Watched => ({
    ...NOW, view: 'light', prefs: { ...NOW.prefs, lightDrift: 1, ...change },
  });
  const recorder = new ScriptRecorder(lit({}), []);
  for (let i = 1; i <= 30; i++) {
    recorder.observe(lit({ lightOffset: (i - 1) / 100 }), i);
    recorder.drifted(lit({ lightOffset: i / 100 }).prefs);
    recorder.advance(4, null);
  }
  recorder.observe(lit({ lightOffset: 0.3, lightDrift: 0 }), 31);
  recorder.advance(4, null);
  const s = recorder.finish();
  assert.deepEqual(
    s.events.map((e) => (e.k === 'set' ? [e.t, e.f, e.v] : e.k)).sort(),
    [[120, 'p.lightDrift', 0], [120, 'p.lightOffset', 0.3]],
  );

  for (const speed of [1, 4]) {
    const player = new ScriptPlayer(s, NOW, { ...NONE, smoothSliders: 0.5 }, speed);
    let moved = false;
    while (!player.finished) {
      const { segments } = player.advance(1);
      player.drift(1);
      moved ||= (readField(player.settings, 'p.lightOffset') as number) > 0;
      for (const { events } of segments) player.apply(events);
    }
    assert.ok(moved);
    assert.equal(readField(player.settings, 'p.lightOffset'), 0.3, String(speed));
  }
});

test('while paused only the last of each thing counts, and every stroke does', () => {
  const recorder = new ScriptRecorder(NOW, []);
  recorder.stroke(STROKE);
  recorder.stroke(STROKE);
  for (const drag of [0.2, 0.3, 0.4]) {
    recorder.observe({ ...NOW, project: editSelected(PROJECT, 'drag', drag) }, 0);
  }
  const { events } = recorder.finish();
  assert.deepEqual(events.map((e) => e.k), ['stroke', 'stroke', 'set']);
  assert.equal(events[2]?.k === 'set' && events[2].v, 0.4);
});

test('a shove is let go of', () => {
  const recorder = new ScriptRecorder(NOW, []);
  const shove = { center: [0.1, 0.2] as const, strength: 0.003, size: 0.1 };
  recorder.advance(4, shove);
  recorder.advance(4, null);
  recorder.advance(4, null);
  assert.deepEqual(
    recorder.finish().events.map((e) => (e.k === 'shove' ? [e.t, e.strength] : null)),
    [[0, 0.003], [4, 0]],
  );
});

// -- saving --------------------------------------------------------------------

const FULL = script([
  { t: 0, k: 'cam', x: 0.25, y: -0.5, zoom: 2 },
  { t: 1, k: 'view', mode: 'light' },
  { t: 2, k: 'rate', rate: 9 },
  { t: 3, k: 'set', f: 'c0.rule', v: RULE, jump: true },
  { t: 3, k: 'set', f: 'c0.mutationSeed', v: 0.024925940576650873, jump: true },
  { t: 3, k: 'set', f: 'p.lightBloom', v: 0.25 },
  { t: 4, k: 'configs', configs: [CONFIG, CONFIG], world: PROJECT.world },
  { t: 5, k: 'reset' },
  { t: 5, k: 'cohort', cohort: 7 },
  { t: 6, k: 'shove', x: 0.5, y: 0.25, strength: -0.5, size: 0.125 },
  { t: 7, k: 'stroke', ...STROKE },
  { t: 8, k: 'stroke', ...STROKE, from: STROKE.uv, uv: [0.625, 0.5] },
  { t: 9, k: 'clear', layer: 'trails' },
], 20, { values: { 'c0.rule': RULE }, field: [STROKE] });
const SCRIPTING = { ...NO_SCRIPTING, enabled: true, script: FULL, smoothRate: 2, loop: true };

test('a script survives a save, a link and a file', () => {
  const doc = toDocument([CONFIG], PROJECT.world, '', SCRIPTING);
  assert.deepEqual(fromDocument(JSON.parse(JSON.stringify(doc))).scripting, SCRIPTING);

  const loc = { origin: 'https://x', pathname: '/', search: '' };
  const url = buildShareUrl(loc, toDocument([CONFIG], PROJECT.world), writeScripting(SCRIPTING));
  assert.deepEqual(fromDocument(decodeShareLink(new URL(url).hash)).scripting, SCRIPTING);
  const cut = fromDocument(decodeShareLink(new URL(url).hash.slice(0, -40)));
  assert.equal(cut.scripting!.script, null);
  assert.deepEqual(cut.configs, [CONFIG], 'the project is still there');

  assert.deepEqual(parseScriptFile(scriptFile('Mine', SCRIPTING)), { name: 'Mine', scripting: SCRIPTING });
  assert.equal(parseScriptFile('{"version":9}'), null);
});

test('a project without one says nothing about scripts', () => {
  const doc = toDocument([CONFIG], PROJECT.world, '', NO_SCRIPTING) as object;
  assert.equal('scripting' in doc, false);
  assert.deepEqual(fromDocument(doc).scripting, NO_SCRIPTING);
});

test('what is malformed is dropped, and only that', () => {
  const doc = writeScripting(SCRIPTING) as { script: { events: unknown[] } };
  doc.script.events = [
    null, { t: -1, k: 'reset' }, { t: 1, k: 'dance' }, { t: 2, k: 'reset' },
    { t: 1, k: 'set', f: 'c0.drag', v: 'x' }, { t: 1, k: 'set', f: 'c0.nope', v: 1 },
    { t: 1, k: 'set', f: 'c0.toString', v: 1 },
    { t: 1, k: 'set', f: 'c0.rule', v: [1, 2] }, { t: 1, k: 'set', f: 'c0.rule', v: '!!' },
    { t: 1, k: 'set', f: 'p.worldSize', v: 4 }, { t: 1, k: 'set', f: 'w.boundaryConditions', v: 9 },
    { t: 1, k: 'set', f: 'c0.drag', v: 0.5 }, { t: 1, k: 'configs', project: {} },
    { t: 1, k: 'stroke', uv: [0, 0] },
  ];
  const { script: read } = readScripting(doc);
  assert.deepEqual(read!.events, [{ t: 1, k: 'set', f: 'c0.drag', v: 0.5 }, { t: 2, k: 'reset' }]);
  for (const bad of [null, 3, [], { script: 5 }, { script: { start: {} } }]) {
    assert.equal(readScripting(bad).script, null);
  }
});

test('the library keeps scripts by name', () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
  const library = new ScriptLibrary(storage);
  assert.equal(library.save('  ', SCRIPTING), false);
  assert.equal(library.save('One', NO_SCRIPTING), false, 'nothing in it');
  assert.ok(library.save(' Two  words ', SCRIPTING));
  assert.deepEqual(new ScriptLibrary(storage).names(), ['Two words']);
  assert.deepEqual(library.load('Two words'), SCRIPTING);
  assert.equal(library.load('toString'), null);
  assert.ok(library.delete('Two words'));
  assert.deepEqual(library.names(), []);
  data.set(SCRIPTS_KEY, '{');
  assert.deepEqual(library.names(), []);
});

// -- the list ------------------------------------------------------------------

test('the list gathers a gesture into one row, which moves and goes as one', () => {
  const s = script([
    { t: 40, k: 'cam', x: 0, y: 0, zoom: 1 },
    { t: 60, k: 'cam', x: 1, y: 0, zoom: 1 },
    { t: 80, k: 'cam', x: 1, y: 0, zoom: 2 },
    { t: 90, k: 'set', f: 'c0.drag', v: 0.2 },
    { t: 100, k: 'set', f: 'c0.drag', v: 0.3 },
    { t: 900, k: 'set', f: 'c0.drag', v: 0.4 },
    { t: 950, k: 'cam', x: 1, y: 0, zoom: 2 },
    { t: 960, k: 'cam', x: 2, y: 0, zoom: 2 },
    { t: 970, k: 'set', f: 'c0.rule', v: RULE, jump: true },
    { t: 970, k: 'set', f: 'c0.mutationSeed', v: 0.5, jump: true },
    { t: 970, k: 'reset' },
  ], 1000, { values: { 'c0.drag': 0.1 } });
  const rows = scriptRows(s);
  assert.deepEqual(rows.map((r) => [r.label, r.from, r.to]), [
    ['Camera', 40, 80], ['Momentum', 90, 100], ['Momentum', 900, 900],
    ['Camera', 950, 960], ['New Behavior', 970, 970], ['Reset', 970, 970],
  ]);
  assert.equal(rows[1]!.detail, '0.1 → 0.3');

  const later = withRowAt(s, rows[0]!, 1040);
  assert.deepEqual(later.events.filter((e) => e.k === 'cam').map((e) => e.t), [950, 960, 1040, 1060, 1080]);
  assert.equal(later.end, 1081);
  assert.equal(withoutRow(s, rows[4]!).events.length, 9);
  assert.equal(withEnd(s, 900).events.length, 5);
});

test('editing a script changes it in every state that had it', () => {
  const history = new History();
  const mine: Project = { ...PROJECT, scripting: { ...NO_SCRIPTING } };
  const other: Project = { ...PROJECT, scripting: { ...NO_SCRIPTING } };
  history.seed(other);
  history.record(other, mine, 'load');
  history.record(mine, editSelected(mine, 'drag', 0.5), 'drag');
  history.replace((p) => (p.scripting === mine.scripting ? { ...p, scripting: SCRIPTING } : p));
  assert.equal(history.undo()!.scripting, SCRIPTING);
  assert.equal(history.undo()!.scripting.script, null);
});
