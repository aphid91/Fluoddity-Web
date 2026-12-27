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
    // xy: pan   z: zoom   w: reserved
    camera     : vec4f,
    grid       : vec4i,   // xy: light grid size   z: entity count   w: color mode
    // x: haze, extinction per world unit   y: a particle's shadow, in widths of
    // itself   z: extinction of a solid wall   w: the selected cohort (< 0 none)
    medium     : vec4f,
    // x: how many cohorts there can be   y: how many configs   z: glow of walls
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
// EVERY SCALE IS FIXED. A signal is measured against constants, never against
// what other particles are doing, so nothing on the far side of the world can
// change who glows here. The price is that Glow is where the cut is and not how
// many are lit: a quiet world can go dark, and an excited one light up whole.
//
// The including file declares what this reads: `canvas_texture`, `light_texture`,
// `matter_texture`, `light_sampler`, and `on_light`: where in the last two a place
// in the world is.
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

// What is middling for the signals that have no natural range: `level` makes 0.5 of
// it. Measured over thirteen presets, in a world of size 1. The brain's is below the
// middle, so that the default Glow leaves none of them dark.
const TYPICAL_BRAIN : f32 = 1.3;
const TYPICAL_SPEED : f32 = 0.0005;
const TYPICAL_TRAIL : f32 = 0.013;
const TYPICAL_CROWDING : f32 = 38000.0;
const TYPICAL_LIGHT : f32 = 0.04;
/// Light Received below this is none.
const DARK : f32 = 0.0001;

/// A strength from nothing up, brought to 0..1 for good: 0 for none, 0.5 for a
/// typical one, and towards 1 from there. `steepness` is how fast it gets there,
/// and suits how much the strength varies.
fn level(strength: f32, typical: f32, steepness: f32) -> f32 {
    if (strength <= 0.0) { return 0.0; }
    return 1.0 / (1.0 + pow(typical / strength, steepness));
}

/// The side of the world, against one of size 1. The same simulation in a bigger
/// world moves by smaller steps and lays fainter trails, both in proportion.
/// `sizingFor` in particleSystem/sizing.ts has the 1024.
fn world_side() -> f32 { return sqrt(u.canvas_res.x * u.canvas_res.y) / 1024.0; }

/// A direction, in turns.
fn turn_of(v: vec2f) -> f32 { return fract(atan2(v.y, v.x) / (2.0 * PI)); }

/// A number in 0..1 for each particle, for good. The golden ratio in integers,
/// where a float would run out of digits.
fn lot(index: u32) -> f32 { return f32((index * 2654435769u) >> 8u) / 16777216.0; }

/// A signal, on its own fixed 0..1 scale.
fn signal_value(signal: i32, e: Entity, index: u32) -> f32 {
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
        case SIGNAL_BRAIN: { return 0.5 + 0.5 * sign(brain) * level(abs(brain), TYPICAL_BRAIN, 1.8); }
        case SIGNAL_COHORT: { return (cohort + 0.5) / u.look.x; }
        case SIGNAL_SPEED: { return level(length(e_vel(e)) * world_side(), TYPICAL_SPEED, 1.5); }
        case SIGNAL_HEADING: { return turn_of(e_vel(e)); }
        case SIGNAL_ANGLE: { return turn_of(e_pos(e)); }
        case SIGNAL_FLOW: {
            let flow = textureSampleLevel(canvas_texture, light_sampler, uv, 0.0).xy;
            return 0.5 + 0.5 * dot(flow, e_vel(e)) / max(length(flow) * length(e_vel(e)), 1e-20);
        }
        case SIGNAL_TRAIL: {
            let flow = textureSampleLevel(canvas_texture, light_sampler, uv, 0.0).xy;
            return level(length(flow) * world_side() / CANVAS_VALUE_SCALE, TYPICAL_TRAIL, 0.9);
        }
        case SIGNAL_CROWDING: {
            // Without the haze, and whatever Shadows is: how many particles, in widths
            // of one to a world unit.
            let matter = textureSampleLevel(matter_texture, light_sampler, on_light(uv), 0.0).x;
            return level((matter - u.medium.x) / (max(u.medium.y, 1e-6) * world_side()),
                         TYPICAL_CROWDING, 1.2);
        }
        case SIGNAL_LIGHT: {
            let light = textureSampleLevel(light_texture, light_sampler, on_light(uv), 0.0).a;
            // In the dark it goes by lot, or lamps lit by light could never start.
            if (light < DARK) { return lot(index); }
            return level(light, TYPICAL_LIGHT, 1.0);
        }
        case SIGNAL_RADIUS: {
            let half_extent = world_half_extent_from_res(u.canvas_res.xy);
            return length(e_pos(e)) / length(half_extent);
        }
        case SIGNAL_X: { return uv.x; }
        case SIGNAL_Y: { return uv.y; }
        case SIGNAL_CONFIG: { return (f32(e_config_index(e)) + 0.5) / u.look.y; }
        case SIGNAL_RANDOM: { return lot(index); }
        default: { return level(abs(brain), TYPICAL_BRAIN, 1.8); }
    }
}

/// A signal times its sensitivity.
fn bands_crossed(signal: f32, sensitivity: f32, e: Entity, index: u32) -> f32 {
    if (sensitivity == 0.0) { return 0.0; }
    // Bands come round, so the very top of one is next to the bottom of another, and
    // is half unlit. What is at the end of its scale is held far enough inside: a
    // world in which everyone is as excited as can be is all lit.
    let inside = 0.25 * min(u.bands.y, 1.0 - u.bands.y) / max(abs(sensitivity), 1.0);
    return sensitivity * clamp(signal_value(i32(signal), e, index), inside, 1.0 - inside);
}

fn particle_glow(e: Entity, index: u32) -> f32 {
    // A selected cohort is the only lamp, whatever the settings say. That is how
    // Light view shows a selection, so nobody's colour is dimmed for it.
    if (u.medium.w >= 0.0) { return select(0.0, 1.0, e_col_params(e).y == u.medium.w); }

    let lit = u.bands.y;
    var glow = 0.0;
    if (lit >= 1.0) { glow = 1.0; }
    else if (lit > 0.0) {
        let phase = bands_crossed(u.signals.x, u.signals.y, e, index)
            + bands_crossed(u.signals.z, u.signals.w, e, index) + u.bands.x;
        // How far from the middle of the lit stretch, going whichever way is nearer.
        let away = abs(fract(phase + 0.5 * lit + 0.5) - 0.5);
        // The edge softens both ways by equal amounts, so Glow stays where the cut is.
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
