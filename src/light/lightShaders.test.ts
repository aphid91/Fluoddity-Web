/**
 * Structural checks on Light view's shaders: what the host and the other camera
 * modes assume about them. As in `camera/shaders/shaders.test.ts`, nothing here
 * compiles WGSL, and everything runs on the EXPANDED source.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveIncludes } from '../../tools/wgslInclude.ts';
import { DROPDOWN_MODES } from '../ui/settingsSpec.ts';
import { BASE_CANVAS_DIM } from '../particleSystem/sizing.ts';
import { CAM_BRUSH_SWATCH_COUNT } from '../camera/cameraUniforms.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const sharedDir = path.join(here, '..', 'shaders');
const expand = (...parts: string[]): string =>
  resolveIncludes(path.join(here, ...parts), { sharedDir }).replace(/\/\/[^\n]*/g, '');

const grid = expand('shaders', 'lightGrid.wgsl');
const solve = expand('shaders', 'lightSolve.wgsl');
const view = expand('shaders', 'lightView.wgsl');
const camBrush = expand('..', 'camera', 'shaders', 'camBrush.wgsl');
const host = (name: string): string => fs.readFileSync(path.join(here, name), 'utf8');

const constant = (source: string, name: string): number => {
  const match = new RegExp(`(?:const|let) ${name}\\s*(?::\\s*\\w+)?\\s*=\\s*([-\\d.]+)`).exec(source);
  assert.ok(match, `${name} is declared`);
  return Number(match[1]);
};

test('a particle has the same colour as in Particles view', () => {
  for (const name of [
    'SWATCH_COLOR_COUNT', 'MODE_BEHAVIOR', 'MODE_COHORT', 'MODE_SWATCH',
    'COHORT_COLOR_CONSTANT',
  ]) {
    assert.equal(constant(view, name), constant(camBrush, name), name);
  }
  assert.match(camBrush, new RegExp(`var saturation = ${constant(view, 'SIGNAL_SATURATION')};`));
  assert.equal(constant(view, 'SWATCH_COLOR_COUNT'), CAM_BRUSH_SWATCH_COUNT);
  const hsv = /fn hsv2rgb[\s\S]*?\n\}/;
  assert.equal(
    hsv.exec(view)?.[0].replace(/\s+/g, ' '),
    hsv.exec(camBrush)?.[0].replace(/\s+/g, ' '),
  );
});

test('a selected cohort is the only lamp, before any setting is read', () => {
  assert.match(
    view,
    /fn particle_glow\([^)]*\) -> f32 \{\s*if \(u\.medium\.w >= 0\.0\) \{ return select\(0\.0, 1\.0, e_col_params\(e\)\.y == u\.medium\.w\); \}/,
  );
});

test('a sprite is the same shape as in Particles view', () => {
  assert.match(camBrush, /gaussian\(centered, 0\.163\)/);
  assert.match(view, /S2 : f32 = 0\.163 \* 0\.163/);
});

test('nothing in Light view flips y', () => {
  for (const source of [grid, view]) {
    assert.doesNotMatch(source, /clip\.y\s*=\s*-|1\.0\s*-\s*(in\.)?uv\.y/);
  }
  assert.match(view, /world_to_screen_ndc\(/);
  assert.match(view, /screen_ndc_to_canvas_uv\(/);
});

test('dead particles neither glow, cast shadows nor draw', () => {
  assert.match(grid, /fn splat[\s\S]*?if \(e_is_dead\(e\)\) \{ return; \}/);
  assert.match(view, /fn vs_sprite[\s\S]*?if \(e_is_dead\(e\)\) \{ return out; \}/);
});

test('a wall blocks light where the overlay shows it as solid', () => {
  const overlay = expand('..', 'assembler', 'shaders', 'frameAssembly.wgsl');
  assert.equal(constant(grid, 'FIELD_OVERLAY_GAIN'), constant(overlay, 'FIELD_OVERLAY_GAIN'));
  // Walls are the field's rg, trails its ba; and Shadows does not thin a wall.
  assert.match(grid, /let push = textureSampleLevel\(field_texture, light_sampler, uv, 0\.0\)\.rg;/);
  assert.match(grid, /let wall = wall_density\(push\);/);
  assert.match(grid, /u\.medium\.x \+ sum\.w \* shadow \+ wall\)/);
});

test('the signals are in the order of the dropdown', () => {
  const names = [...view.matchAll(/const (SIGNAL_\w+) : i32 = (\d+);/g)]
    .map((m) => [m[1]!, Number(m[2])] as const);
  assert.deepEqual(names.map(([, i]) => i), DROPDOWN_MODES.lightSignal.map((_, i) => i));
  // Every one is read by the switch, but for the default.
  for (const [name] of names.slice(1)) assert.match(view, new RegExp(`case ${name}: \\{`));
  assert.equal(names[0]![0], 'SIGNAL_BRAIN_STRENGTH');
});

test('light is local: nothing about the whole population is worked out', () => {
  // The simulation is local, so what one place looks like must not hang on what
  // another is doing. The grids are one entry a pixel; a buffer of anything else
  // that particles or pixels write is a statistic over all of them.
  const written = [...grid.matchAll(/var<storage, read_write> (\w+)/g)].map((m) => m[1]!);
  assert.deepEqual(written.sort(), ['bodies', 'deposits', 'memory', 'scene', 'vectors']);
  // And a world's size is told from its canvas as `sizingFor` sets it.
  assert.match(grid, new RegExp(`fn world_side\\(\\) -> f32 \\{ return sqrt\\(u\\.canvas_res\\.x \\* u\\.canvas_res\\.y\\) / ${BASE_CANVAS_DIM}\\.0; \\}`));
});

test('textures are sampled at an explicit level', () => {
  for (const source of [grid, solve, view]) assert.doesNotMatch(source, /textureSample\(/);
});

test('the host and the shaders agree on sizes', () => {
  const lightView = host('lightView.ts');
  const solver = host('lightSolver.ts');
  assert.equal(constant(lightView, 'DEPOSITS'), constant(grid, 'DEPOSITS'));
  assert.match(grid, /@workgroup_size\(256\)\s*fn splat/);
  assert.equal(constant(lightView, 'SPLAT_WORKGROUP'), 256);
  assert.match(grid, /@workgroup_size\(8, 8\)\s*fn resolve/);
  assert.match(grid, /@workgroup_size\(8, 8\)\s*fn finish/);
  assert.equal(constant(lightView, 'PIXEL_WORKGROUP'), 8);
  for (const entry of ['up', 'around', 'down', 'gather']) {
    assert.match(solve, new RegExp(`@workgroup_size\\(256\\)\\s*fn ${entry}\\(`));
  }
  assert.equal(constant(solver, 'WORKGROUP'), 256);
  for (const words of ['kept', 'other', 'arriving']) {
    const [, plain, lit] =
      new RegExp(`fn ${words}_words\\(\\) -> i32 \\{ return select\\((\\d), (\\d), OUTSIDE\\); \\}`).exec(solve)!;
    for (const [name, count] of [['plain', plain], ['outside', lit]] as const) {
      assert.match(solver, new RegExp(`${name}: \\{[^}]*${words}: ${4 * Number(count)}\\b`));
    }
  }
  for (const entry of ['splat', 'colors']) {
    assert.match(grid, new RegExp(`@workgroup_size\\(256\\)\\s*fn ${entry}\\(`));
  }
  for (const entry of ['bounce', 'finish_lit']) {
    assert.match(grid, new RegExp(`@workgroup_size\\(8, 8\\)\\s*fn ${entry}\\(`));
  }
});

test('light that goes on bouncing always dies away', () => {
  // Turning a pure hue by 60 degrees and clipping it makes it a third brighter.
  assert.ok(constant(grid, 'MAX_ALBEDO') * (4 / 3) < 1);
  // Eased along with the scene it is added to, or it would pile up in Afterglow.
  assert.match(grid, /MAX_ALBEDO \* u\.finish\.y \* u\.finish\.x \* \(matter \* light \+ caught\)/);
  // And fog only gives back what it stops, not what slips by.
  assert.match(grid, /give_back\(gid\.xy, FOG_EXTINCTION \* caught\)/);
});

test('a beam leaves each end of a step the way that end faces', () => {
  assert.match(solve, /return join\(Ray\(p\.F, p\.B, p\.T, p\.SF, p\.SB\), Ray\(q\.F, q\.B, q\.T, q\.SF, q\.SB\)\);/);
  assert.match(solve, /Half\(light \* beam\(v\.zw, ahead\), light \* beam\(v\.zw, -ahead\)/);
  // The axes trade places in the second pass, for both of the pixel's vectors.
  assert.match(solve, /select\(vectors\[i\]\.yxwz, vectors\[i\], params\.level\.y == 0\)/);
});

test('light going back along a ray is turned back', () => {
  // The conjugate that keeps `down` the exact derivative of `up`. Without it
  // hue drag still looks plausible, and is wrong for half the light.
  assert.match(solve, /fn turn_back\(T: vec3f\) -> vec3f \{ return vec3f\(T\.xy, -T\.z\); \}/);
  assert.match(solve, /p\.B \+ through\(turn_back\(p\.T\), q\.B\)/);
  assert.match(solve, /through\(turn_back\(q\.T\), m\.far\)/);
});

test('fog stops light as much one way along a ray as the other', () => {
  // `T` is one number for both ways. An odd power of `along` would still look
  // like light, and be wrong.
  assert.match(solve, /let along = dot\(trail, d\);\s*let cos2 = 2\.0 \* along \* along \//);
  assert.match(solve, /depth \* mean \* share/);
  // Off, it is not there at all.
  assert.match(solve, /override FOG : bool = false;/);
  assert.match(solve, /if \(FOG\) \{\s*needles = across_needles/);
});

test('every constant a Light shader uses is one it has', () => {
  // Nothing here compiles WGSL, and an include that lost one would pass every
  // other test and leave Light view blank.
  for (const [name, source] of Object.entries({ grid, solve, view })) {
    const known = new Set(
      [...source.matchAll(/\b(?:const|override|let|var(?:<[^>]*>)?)\s+(\w+)/g)].map((m) => m[1]!),
    );
    const used = new Set(source.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g));
    assert.deepEqual([...used].filter((u) => !known.has(u)), [], name);
  }
});
