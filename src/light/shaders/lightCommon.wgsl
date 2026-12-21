// What the two halves of Light view agree on: the uniform, a particle's colour,
// and how brightly it glows. Included after common.wgsl by lightGrid.wgsl (which
// builds the scene the solver reads) and lightView.wgsl (which draws the result),
// so a particle is the same lamp in both.

const SWATCH_COLOR_COUNT: i32 = 40;

// The colour modes and constants of camBrush.wgsl, repeated here rather than
// shared: `lightShaders.test.ts` holds the two files to the same values, so
// toggling between Particles and Light never changes a particle's hue.
const MODE_BEHAVIOR: i32 = 0;
const MODE_COHORT: i32   = 1;
const MODE_SWATCH: i32   = 2;
const COHORT_COLOR_CONSTANT: f32 = 0.75;
const SIGNAL_SATURATION: f32 = 0.8;
const COHORT_DIM: f32 = 0.125;
const COHORT_WASH: f32 = 0.25;

struct LightUniforms {
    canvas_res : vec4f,   // xy: canvas size   zw: window size
    camera     : vec4f,   // xy: pan   z: zoom   w: reserved
    grid       : vec4i,   // xy: light grid size   z: entity count   w: color mode
    // x: haze, extinction per world unit   y: a particle's shadow, in widths of
    // itself   z: the fraction of particles that glow   w: highlighted cohort (< 0 none)
    medium     : vec4f,
    // xy: radians of hue a pixel step turns in x and in y, in an average trail
    // z: crossfire gain   w: sprite size
    look       : vec4f,
    // x: how far every particle's colour is pulled to one tint   y: its hue
    // z: what decides who glows, a LAMPS_*   w: how brightly lit air shows
    style      : vec4f,
    // x: the tint's saturation   y: moonlight   zw: unused
    shade      : vec4f,
    swatches   : array<vec4f, 40>,   // see CamBrushUniforms
}

fn hsv2rgb(c: vec3f) -> vec3f {
    let K = vec4f(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
    let p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
    return c.z * mix(K.xxx, clamp(p - K.xxx, vec3f(0.0), vec3f(1.0)), c.y);
}

fn particle_color(e: Entity, mode: i32, entry: vec4f, highlighted: f32) -> vec3f {
    let signals = e_col_params(e);
    var hue = entry.x;
    var saturation = entry.y;
    if (mode != MODE_SWATCH) {
        let signal = select(signals.x, signals.y * COHORT_COLOR_CONSTANT, mode == MODE_COHORT);
        hue = entry.z * signal + entry.w;
        saturation = SIGNAL_SATURATION;
    }
    var dim = 1.0;
    if (highlighted >= 0.0 && signals.y != highlighted) {
        dim = COHORT_DIM;
        saturation *= COHORT_WASH;
    }
    let own = hsv2rgb(vec3f(hue, saturation, 1.0));
    let tint = hsv2rgb(vec3f(u.style.y, u.shade.x, 1.0));
    return dim * mix(own, tint, u.style.x);
}

// WHO GLOWS. Either way `medium.z` is the fraction that do, of particles or of
// cohorts. In step with `DROPDOWN_MODES.lightLamps`.
const LAMPS_SIGNAL : f32 = 0.0;
const LAMPS_COHORTS : f32 = 1.0;

// BY SIGNAL, the brain decides. `col_params.x` is a raw output of the black box
// whose scale is arbitrary and differs from rule to rule, so excitement is judged
// by RANK: the most excited fraction of the population lights up, whatever the
// numbers are. (Comparing with the average instead lets one loud cohort put out
// everybody else.) `threshold` is that rank's signal, measured on the GPU from a
// histogram -- see `measure` in lightGrid.wgsl.
//
// In octaves, counted from the faintest signal told apart from none.
const SIGNAL_OCTAVES : f32 = 16.0;
fn excitement(e: Entity) -> f32 {
    return clamp(log2(max(abs(e_col_params(e).x), 1e-9)) + 12.0, 0.0, SIGNAL_OCTAVES);
}
fn particle_glow(e: Entity, threshold: f32) -> f32 {
    if (u.style.z == LAMPS_COHORTS) {
        // Whole cohorts, evenly spread: a fraction of 1/3 is every third.
        let f = u.medium.z;
        return select(0.0, 1.0, fract(e_col_params(e).y * f + 0.5 * f) < f);
    }
    return smoothstep(threshold - 0.25, threshold, excitement(e));
}

const SIGNAL_BINS : i32 = 64;
// What the GPU knows about the population, all of it a frame old: the signal
// histogram, then these.
const STAT_THRESHOLD : i32 = 64;     // f32 bits, in octaves
const STAT_SETTLED : i32 = 65;       // whether the two averages have a past to ease from
const STAT_TRAIL_SUM : i32 = 66;     // fixed point
const STAT_TRAIL_COUNT : i32 = 67;
const STAT_TRAIL_MEAN : i32 = 68;    // f32 bits
const STATS_WORDS : i32 = 69;

// COLOUR AS (Y, C): a brightness, and a point in the plane whose angle is the
// hue. Linear both ways, so light adds the same in either form -- and turning C
// turns the hue, which is all Hue Drag does.
fn rgb_to_yc(c: vec3f) -> vec3f {
    return vec3f(c.x + c.y + c.z, 2.0 * c.x - c.y - c.z, 1.7320508 * (c.y - c.z)) / 3.0;
}
fn yc_to_rgb(v: vec3f) -> vec3f {
    let g = 0.8660254 * v.z;
    return vec3f(v.x + v.y, v.x - 0.5 * v.y + g, v.x - 0.5 * v.y - g);
}
