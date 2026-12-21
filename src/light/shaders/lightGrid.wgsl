// Particles -> the grid the light solver reads, and the solver's result ->
// textures the view samples.
//
//   splat    every particle adds its shadow, and its glow if it has one
//   measure  how strong a brain signal it takes to glow, and an average trail
//   resolve  sums -> (source colour, extinction), and the trail field -> turning
//   finish   the solved light -> two filterable textures
//
// The grid covers the world exactly and is stored in canvas-texture order: row 0
// is the row canvas uv.y = 0 samples. Every consumer goes through world_to_uv,
// so there is no flip anywhere in Light view.
#include "common.wgsl"
#include "lightCommon.wgsl"

@group(0) @binding(0) var<uniform> u : LightUniforms;
@group(0) @binding(1) var<storage, read> entities : array<Entity>;
// Four per pixel: glow as (Y, Cx, Cy), then shadow. Fixed point, as WGSL has no
// float atomics.
@group(0) @binding(2) var<storage, read_write> deposits : array<atomic<i32>>;
@group(0) @binding(3) var<storage, read_write> stats : array<atomic<u32>, STATS_WORDS>;
@group(0) @binding(4) var<storage, read_write> scene : array<vec4f>;
@group(0) @binding(5) var<storage, read_write> turning : array<vec2f>;
@group(0) @binding(6) var canvas_texture : texture_2d<f32>;
@group(0) @binding(7) var canvas_sampler : sampler;
@group(0) @binding(8) var<storage, read> result : array<vec4f>;
@group(0) @binding(9) var light_out : texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var threads_out : texture_storage_2d<rgba16float, write>;
// The painted field: walls in rg, trails in ba.
@group(0) @binding(11) var field_texture : texture_2d<f32>;

// 2^10 counts per particle, more or less: a pixel can hold a couple of million
// before it wraps.
const DEPOSIT_SCALE : f32 = 1024.0;
// A deposit counts particles this wide, so that bigger ones weigh more and an
// ordinary one weighs about 1.
const ORDINARY_WIDTH : f32 = 1.0 / 256.0;
// About how many particles the histogram needs. The rest skip its atomics.
const SAMPLED : i32 = 65536;
// The average trail is taken over at most 128 x 128 pixels, for the same reason,
// which with the clamp keeps its sum in u32.
const TRAIL_SAMPLES : i32 = 128;
const TRAIL_SCALE : f32 = 1048576.0;
const TRAIL_MAX : f32 = 0.1;
// Trails fainter than this on average are a world that is mostly empty, and
// scaling them up to ordinary strength would only be amplifying noise.
const TRAIL_FLOOR : f32 = 0.0003;
// Extinction of a solid wall, per world unit: a thin stroke is opaque.
const WALL_DENSITY : f32 = 300.0;
// frameAssembly.wgsl's, so that a wall blocks light where it looks solid.
const FIELD_OVERLAY_GAIN : f32 = 40.0;

@compute @workgroup_size(256)
fn splat(@builtin(global_invocation_id) gid: vec3u) {
    if (gid.x >= u32(u.grid.z)) { return; }
    let e = entities[gid.x];
    if (e_is_dead(e)) { return; }

    if (i32(gid.x) % max(1, u.grid.z / SAMPLED) == 0) {
        let bin = i32(excitement(e) / SIGNAL_OCTAVES * f32(SIGNAL_BINS));
        atomicAdd(&stats[min(bin, SIGNAL_BINS - 1)], 1u);
    }

    let size = vec2f(u.grid.xy);
    let at = world_to_uv(e_pos(e), u.canvas_res.xy) * size - 0.5;
    let corner = floor(at);
    let f = at - corner;

    let entry = u.swatches[clamp(e_config_index(e), 0, SWATCH_COLOR_COUNT - 1)];
    let glow = particle_glow(e, bitcast<f32>(atomicLoad(&stats[STAT_THRESHOLD])));
    let bulk = DEPOSIT_SCALE * 2.0 * e_size(e) / ORDINARY_WIDTH;
    let color = glow * rgb_to_yc(particle_color(e, u.grid.w, entry, u.medium.w));

    // Spread over the four pixels around it, so a particle drifting across the
    // grid slides rather than hops.
    for (var k = 0u; k < 4u; k++) {
        let o = strip_corner(k);
        let pixel = vec2i(corner + o);
        if (any(pixel < vec2i(0)) || any(pixel >= u.grid.xy)) { continue; }
        let w = mix(1.0 - f.x, f.x, o.x) * mix(1.0 - f.y, f.y, o.y) * bulk;
        let i = 4 * (pixel.y * u.grid.x + pixel.x);
        atomicAdd(&deposits[i + 3], i32(w));
        // Most particles are dark, and an atomic is the dear part of this loop.
        if (glow > 0.0) {
            atomicAdd(&deposits[i], i32(color.x * w));
            atomicAdd(&deposits[i + 1], i32(color.y * w));
            atomicAdd(&deposits[i + 2], i32(color.z * w));
        }
    }
}

@compute @workgroup_size(1)
fn measure() {
    var counts : array<f32, SIGNAL_BINS>;
    var total = 0.0;
    for (var i = 0; i < SIGNAL_BINS; i++) {
        counts[i] = f32(atomicExchange(&stats[i], 0u));
        total += counts[i];
    }
    if (total == 0.0) { return; }

    // Down from the most excited until enough particles are above.
    var wanted = u.medium.z * total;
    var edge = 0.0;
    for (var i = SIGNAL_BINS - 1; i >= 0; i--) {
        if (counts[i] >= wanted) {
            edge = f32(i + 1) - wanted / max(counts[i], 1.0);
            break;
        }
        wanted -= counts[i];
    }
    let now = edge / f32(SIGNAL_BINS) * SIGNAL_OCTAVES;

    let trails = f32(atomicExchange(&stats[STAT_TRAIL_SUM], 0u)) / TRAIL_SCALE
        / f32(max(1u, atomicExchange(&stats[STAT_TRAIL_COUNT], 0u)));

    // Followed slowly, as an eye adjusts: a population that grows excited all at
    // once flares before the threshold catches up with it.
    let settled = atomicExchange(&stats[STAT_SETTLED], 1u) != 0u;
    let ease = select(1.0, 0.04, settled);
    ease_stat(STAT_THRESHOLD, now, ease);
    ease_stat(STAT_TRAIL_MEAN, trails, ease);
}

fn ease_stat(index: i32, now: f32, ease: f32) {
    let before = bitcast<f32>(atomicLoad(&stats[index]));
    atomicStore(&stats[index], bitcast<u32>(mix(before, now, ease)));
}

@compute @workgroup_size(8, 8)
fn resolve(@builtin(global_invocation_id) gid: vec3u) {
    if (any(vec2i(gid.xy) >= u.grid.xy)) { return; }
    let i = i32(gid.y) * u.grid.x + i32(gid.x);
    let sum = vec4f(f32(atomicExchange(&deposits[4 * i], 0)),
                    f32(atomicExchange(&deposits[4 * i + 1], 0)),
                    f32(atomicExchange(&deposits[4 * i + 2], 0)),
                    f32(atomicExchange(&deposits[4 * i + 3], 0))) / DEPOSIT_SCALE;

    // Extinction is particles per unit area times how wide a shadow each casts.
    // Light and shadow come from the same matter: a pixel's source colour is its
    // glow averaged over everything in it that stops light, haze included.
    let pixel = 2.0 * world_half_extent_from_res(u.canvas_res.xy) / vec2f(u.grid.xy);
    let shadow = u.medium.y * ORDINARY_WIDTH / (pixel.x * pixel.y);
    let uv = (vec2f(gid.xy) + 0.5) / vec2f(u.grid.xy);
    let wall = 1.0 - exp(-FIELD_OVERLAY_GAIN
        * length(textureSampleLevel(field_texture, canvas_sampler, uv, 0.0).rg));
    // Squared: the faint skirt of a stroke should not fog the air beside it.
    let now = vec4f(sum.xyz * shadow,
                    u.medium.x + sum.w * shadow + WALL_DENSITY * wall * wall);

    // Eased over a couple of frames. Signals are noisy and a particle near the
    // threshold blinks, which one sprite hides and the air it lights does not.
    let before = vec4f(scene[i].xyz * scene[i].w, scene[i].w);
    let eased = mix(before, now, 0.4);
    scene[i] = vec4f(eased.xyz / max(eased.w, 1e-9), eased.w);

    let flow = textureSampleLevel(canvas_texture, canvas_sampler, uv, 0.0).xy / CANVAS_VALUE_SCALE;
    let every = max(vec2i(1), u.grid.xy / TRAIL_SAMPLES);
    if (all(vec2i(gid.xy) % every == vec2i(0))) {
        atomicAdd(&stats[STAT_TRAIL_SUM], u32(min(length(flow), TRAIL_MAX) * TRAIL_SCALE));
        atomicAdd(&stats[STAT_TRAIL_COUNT], 1u);
    }
    // Trail strength differs tenfold between presets, so Hue Drag is measured in
    // average trails: a setting then means about the same in every one.
    let average = max(bitcast<f32>(atomicLoad(&stats[STAT_TRAIL_MEAN])), TRAIL_FLOOR);
    turning[i] = u.look.xy * flow / average;
}

@compute @workgroup_size(8, 8)
fn finish(@builtin(global_invocation_id) gid: vec3u) {
    if (any(vec2i(gid.xy) >= u.grid.xy)) { return; }
    let i = 2 * (i32(gid.y) * u.grid.x + i32(gid.x));
    // Fluence runs to 2 pi times the source; stored so that 1 is "surrounded".
    let light = max(yc_to_rgb(result[i].xyz) / (2.0 * PI), vec3f(0.0));
    // Crossfire is one light TIMES another. Its root would be on light's own
    // scale, but also lifts the faintest threads into a wash that covers
    // everything; this lies between the two.
    let t = result[i + 1].xyz;
    let threads = 1.6 * max(yc_to_rgb(t), vec3f(0.0)) * pow(max(t.x, 1e-9), -0.3);
    textureStore(light_out, vec2i(gid.xy), vec4f(light, 1.0));
    textureStore(threads_out, vec2i(gid.xy), vec4f(threads, 1.0));
}
