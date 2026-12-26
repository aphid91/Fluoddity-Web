// What the two halves of Light view agree on: the uniform, a particle's colour,
// and how brightly it glows. Included after common.wgsl by lightGrid.wgsl (which
// builds the scene the solver reads) and lightView.wgsl (which draws the result),
// so a particle is the same lamp in both.

#include "lightColor.wgsl"

const SWATCH_COLOR_COUNT: i32 = 40;

// The colour modes and constants of camBrush.wgsl, repeated here rather than
// shared: `lightShaders.test.ts` holds the two files to the same values, so
// toggling between Particles and Light never changes a particle's hue.
const MODE_BEHAVIOR: i32 = 0;
const MODE_COHORT: i32   = 1;
const MODE_SWATCH: i32   = 2;
const COHORT_COLOR_CONSTANT: f32 = 0.75;
const SIGNAL_SATURATION: f32 = 0.8;

// Offsets and what each lane means in physical units: lightUniforms.ts.
struct LightUniforms {
    canvas_res : vec4f,   // xy: canvas size   zw: window size
    // xy: pan   z: zoom   w: how much of a new solve's population the ranks take up
    camera     : vec4f,
    grid       : vec4i,   // xy: light grid size   z: entity count   w: color mode
    // x: haze, extinction per world unit   y: a particle's shadow, in widths of
    // itself   z: extinction of a solid wall   w: the selected cohort (< 0 none)
    medium     : vec4f,
    // xy: reserved   z: glow of walls
    // w: sprite size
    look       : vec4f,
    // The two signals, SIGNAL_*, and how many bands each spans: x with y, z with w
    signals    : vec4f,
    // x: offset, in bands   y: the lit fraction of a band   z: softness of its
    // edges   w: glow of the unlit
    bands      : vec4f,
    // x: light strength   y: how brightly lit air shows   z: radians the hue of
    // emitted light is turned   w: its saturation, against the lamp's
    light      : vec4f,
    // x: a lamp's own brightness   y: brightness of matter catching light
    // z: how much of its own colour matter keeps   w: moonlight
    matter     : vec4f,
    // rgb: the tint   w: how far every particle's colour is pulled to it
    tint       : vec4f,
    // x: how much of a new solve's scene is taken up   y: how much of the light
    // falling on matter it gives back
    // z: how much of a new solve's light is remembered, for Light Received
    // w: Headlights, as the length of `facing` in lightSolve.wgsl, signed
    finish     : vec4f,
    // rgb: the static lights, in colour and in brightness   bar.w: 1 when a
    // deposit off one side of the grid belongs on the other
    bar        : vec4f,
    sun        : vec4f,
    // How far the grid is moved against the world, in pixels of it. xy: in this
    // solve   zw: in the last one, whose light is still being read. See `jitters`
    // in lightMath.ts.
    shift      : vec4f,
    // xyz: Trail Fog, as `fog_density` has it, x being 0 for none   w: how brightly
    // it shows
    fog        : vec4f,
    swatches   : array<vec4f, 40>,   // see CamBrushUniforms
}

fn hsv2rgb(c: vec3f) -> vec3f {
    let K = vec4f(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
    let p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
    return c.z * mix(K.xxx, clamp(p - K.xxx, vec3f(0.0), vec3f(1.0)), c.y);
}

fn particle_color(e: Entity, mode: i32, entry: vec4f) -> vec3f {
    let signals = e_col_params(e);
    var hue = entry.x;
    var saturation = entry.y;
    if (mode != MODE_SWATCH) {
        let signal = select(signals.x, signals.y * COHORT_COLOR_CONSTANT, mode == MODE_COHORT);
        hue = entry.z * signal + entry.w;
        saturation = SIGNAL_SATURATION;
    }
    let own = hsv2rgb(vec3f(hue, saturation, 1.0));
    return mix(own, u.tint.rgb, u.tint.w);
}

// ---------------------------------------------------------------------------
// WHO GLOWS
//
// A SIGNAL is any number a particle has, brought to 0..1. Sensitivity says how
// many times that range is cut into bands, Offset slides the bands along it, and
// the top of each band is lit:
//
//     lit when fract(sensitivity * signal + offset) > 1 - glow
//
// So one band lights the highest, and minus one the lowest.
//
// MOST SIGNALS ARE RANKS: 0.7 means "higher than 70% of the population". Their
// raw scales are arbitrary and differ from rule to rule, so no fixed cut would
// mean the same twice. In ranks every band holds the same number of particles,
// and Glow is the fraction that is lit whatever the signal. The ranks are found
// from a histogram: `survey` and `measure` in lightGrid.wgsl. The rest are
// spread evenly to begin with, or are places, where even spacing is the point.
//
// The including file declares what this reads: `ranks`, `canvas_texture`,
// `light_texture`, `matter_texture`, `light_sampler`, and `on_light`: where in
// those two a place in the world is.
// ---------------------------------------------------------------------------

// In step with `DROPDOWN_MODES.lightSignal`.
const SIGNAL_BRAIN_STRENGTH : i32 = 0;
const SIGNAL_COHORT_SCATTERED : i32 = 1;
const SIGNAL_BRAIN : i32 = 2;
const SIGNAL_COHORT : i32 = 3;
const SIGNAL_SPEED : i32 = 4;
const SIGNAL_HEADING : i32 = 5;
const SIGNAL_FLOW : i32 = 6;
const SIGNAL_TRAIL : i32 = 7;
const SIGNAL_CROWDING : i32 = 8;
const SIGNAL_LIGHT : i32 = 9;
const SIGNAL_RADIUS : i32 = 10;
const SIGNAL_ANGLE : i32 = 11;
const SIGNAL_X : i32 = 12;
const SIGNAL_Y : i32 = 13;
const SIGNAL_CONFIG : i32 = 14;
const SIGNAL_RANDOM : i32 = 15;

// Bins over a signal's range, and a table one longer: `ranks[k]` is the fraction
// of the population below bin k. One table per signal, end to end.
const SIGNAL_BINS : i32 = 256;
const RANK_WORDS : i32 = 514;

// A strength on a scale of 16 octaves, the faintest told apart from none being
// 2^faintest.
fn octaves(strength: f32, faintest: f32) -> f32 {
    return clamp((log2(max(strength, 1e-30)) - faintest) / 16.0, 0.0, 1.0);
}

fn is_ranked(signal: i32) -> bool {
    return signal != SIGNAL_COHORT_SCATTERED && signal != SIGNAL_HEADING
        && signal != SIGNAL_RADIUS && signal != SIGNAL_ANGLE && signal != SIGNAL_X
        && signal != SIGNAL_Y && signal != SIGNAL_RANDOM;
}

/// A direction, in turns.
fn turn_of(v: vec2f) -> f32 { return fract(atan2(v.y, v.x) / (2.0 * PI)); }

/// A number in 0..1 for each particle, for good. The golden ratio in integers,
/// where a float would run out of digits.
fn lot(index: u32) -> f32 { return f32((index * 2654435769u) >> 8u) / 16777216.0; }

/// A signal on its own 0..1 scale, before ranking.
fn raw_signal(signal: i32, e: Entity, index: u32) -> f32 {
    let brain = e_col_params(e).x;
    let cohort = e_col_params(e).y;
    let uv = world_to_uv(e_pos(e), u.canvas_res.xy);
    switch (signal) {
        case SIGNAL_COHORT_SCATTERED: {
            // Digits in base 3, reversed: a fraction of 1/3 is every third cohort,
            // 1/9 every ninth, and anything between is as evenly spread as it can be.
            var digits = u32(max(cohort, 0.0));
            var place = 1.0 / 3.0;
            var sum = 0.0;
            for (var k = 0; k < 6; k++) {
                sum += f32(digits % 3u) * place;
                digits /= 3u;
                place /= 3.0;
            }
            return 1.0 - sum - 1.5 * place;
        }
        case SIGNAL_BRAIN: { return 0.5 + 0.5 * sign(brain) * octaves(abs(brain), -12.0); }
        case SIGNAL_COHORT: { return (cohort + 0.5) / f32(SIGNAL_BINS); }
        case SIGNAL_SPEED: { return octaves(length(e_vel(e)), -20.0); }
        case SIGNAL_HEADING: { return turn_of(e_vel(e)); }
        case SIGNAL_ANGLE: { return turn_of(e_pos(e)); }
        case SIGNAL_FLOW: {
            let flow = textureSampleLevel(canvas_texture, light_sampler, uv, 0.0).xy;
            return 0.5 + 0.5 * dot(flow, e_vel(e)) / max(length(flow) * length(e_vel(e)), 1e-20);
        }
        case SIGNAL_TRAIL: {
            let flow = textureSampleLevel(canvas_texture, light_sampler, uv, 0.0).xy;
            return octaves(length(flow) / CANVAS_VALUE_SCALE, -20.0);
        }
        case SIGNAL_CROWDING: {
            return octaves(textureSampleLevel(matter_texture, light_sampler, on_light(uv), 0.0).x, -3.0);
        }
        case SIGNAL_LIGHT: {
            return octaves(textureSampleLevel(light_texture, light_sampler, on_light(uv), 0.0).a, -14.0);
        }
        case SIGNAL_RADIUS: {
            let half_extent = world_half_extent_from_res(u.canvas_res.xy);
            return length(e_pos(e)) / length(half_extent);
        }
        case SIGNAL_X: { return uv.x; }
        case SIGNAL_Y: { return uv.y; }
        case SIGNAL_CONFIG: { return (f32(e_config_index(e)) + 0.5) / f32(SIGNAL_BINS); }
        case SIGNAL_RANDOM: { return lot(index); }
        default: { return octaves(abs(brain), -12.0); }
    }
}

/// Which of the two signals `k` is.
fn signal_of(k: i32) -> i32 { return i32(select(u.signals.x, u.signals.z, k == 1)); }

/// Signal `k` times its sensitivity.
fn bands_crossed(k: i32, e: Entity, index: u32) -> f32 {
    let sensitivity = select(u.signals.y, u.signals.w, k == 1);
    if (sensitivity == 0.0) { return 0.0; }
    let signal = signal_of(k);
    var value = raw_signal(signal, e, index);
    if (is_ranked(signal)) {
        // A crowd at zero is ranked by lot. If it all had one rank, a population in
        // the dark could never be lit by its own darkness.
        value = select(value * f32(SIGNAL_BINS), lot(index), value <= 0.0);
        let at = min(value, f32(SIGNAL_BINS) - 0.5);
        let bin = i32(at) + k * (SIGNAL_BINS + 1);
        value = mix(ranks[bin], ranks[bin + 1], fract(at));
    }
    return sensitivity * value;
}

fn particle_glow(e: Entity, index: u32) -> f32 {
    // A selected cohort is the only lamp, whatever the settings say. That is how
    // Light view shows a selection, so nobody's colour is dimmed for it.
    if (u.medium.w >= 0.0) { return select(0.0, 1.0, e_col_params(e).y == u.medium.w); }

    let lit = u.bands.y;
    var glow = 0.0;
    if (lit >= 1.0) { glow = 1.0; }
    else if (lit > 0.0) {
        let phase = bands_crossed(0, e, index) + bands_crossed(1, e, index) + u.bands.x;
        // How far from the middle of the lit stretch, going whichever way is nearer.
        let away = abs(fract(phase + 0.5 * lit + 0.5) - 0.5);
        // The edge softens both ways by equal amounts, so Glow stays the average.
        let soft = max(0.5 * u.bands.z * min(lit, 1.0 - lit), 1e-4);
        glow = 1.0 - smoothstep(0.5 * lit - soft, 0.5 * lit + soft, away);
    }
    return mix(u.bands.w, 1.0, glow);
}

/// The light a surface of this colour gives off, as (Y, C).
fn emitted(color: vec3f) -> vec3f {
    let yc = rgb_to_yc(color);
    let c = cos(u.light.z) * u.light.w;
    let s = sin(u.light.z) * u.light.w;
    return vec3f(yc.x, c * yc.y - s * yc.z, s * yc.y + c * yc.z);
}

// What the GPU knows about the population: the two signals' histograms, then these.
const STAT_SURVEYED : i32 = 512;     // which signals the ranks are of; 0 for none yet
const STAT_TRAIL_SUM : i32 = 513;    // fixed point
const STAT_TRAIL_COUNT : i32 = 514;
const STAT_TRAIL_MEAN : i32 = 515;   // f32 bits
const STATS_WORDS : i32 = 516;
