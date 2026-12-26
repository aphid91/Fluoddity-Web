// Particles -> the grid the light solver reads, and the solver's result ->
// textures the view samples.
//
//   survey   histograms of the signals that decide who glows
//   measure  those histograms -> ranks, and an average trail
//   splat    every particle adds its shadow, and its glow if it has one
//   resolve  sums -> (source colour, extinction), and the trail field -> how it
//            turns the light's hue
//   finish   the solved light -> a filterable texture
//
// And only while something needs them:
//
//   colors   what colour the matter in each pixel is     (Bounce Light)
//   bounce   some of the last solve's light, given back  (Bounce Light)
//   bounce_fog   the same where there is Trail Fog, which gives some back as well
//   finish_lit   `finish`, and the static lights as well
//   finish_fog, finish_lit_fog   and how Trail Fog shows it all
//
// The grid covers the world exactly and is stored in canvas-texture order: row 0
// is the row canvas uv.y = 0 samples. Every consumer goes through world_to_uv,
// so there is no flip anywhere in Light view.
#include "common.wgsl"
#include "lightCommon.wgsl"
#include "lightFog.wgsl"

@group(0) @binding(0) var<uniform> u : LightUniforms;
@group(0) @binding(1) var<storage, read> entities : array<vec4f>;
#include "entityLoad.wgsl"
// DEPOSITS per pixel: glow as (Y, Cx, Cy), shadow, then the way each lamp is
// heading, times its Y. Fixed point, as WGSL has no float atomics.
@group(0) @binding(2) var<storage, read_write> deposits : array<atomic<i32>>;
@group(0) @binding(3) var<storage, read_write> stats : array<atomic<u32>, STATS_WORDS>;
@group(0) @binding(4) var<storage, read_write> scene : array<vec4f>;
@group(0) @binding(5) var<storage, read_write> vectors : array<vec4f>;
@group(0) @binding(6) var canvas_texture : texture_2d<f32>;
@group(0) @binding(7) var light_sampler : sampler;
@group(0) @binding(8) var<storage, read> result : array<vec4f>;
@group(0) @binding(9) var light_out : texture_storage_2d<rgba16float, write>;
// x: extinction
@group(0) @binding(10) var matter_out : texture_storage_2d<rgba16float, write>;
// The painted field: walls in rg, trails in ba.
@group(0) @binding(11) var field_texture : texture_2d<f32>;
// What the last solve left, for the signals that are about surroundings.
@group(0) @binding(12) var light_texture : texture_2d<f32>;
@group(0) @binding(13) var matter_texture : texture_2d<f32>;
@group(0) @binding(14) var<storage, read_write> ranks : array<f32, RANK_WORDS>;
// Per pixel, how bright it has been lately.
@group(0) @binding(15) var<storage, read_write> memory : array<f32>;
// Three per pixel: the colours of the matter in it, summed as `deposits` are.
@group(0) @binding(16) var<storage, read_write> bodies : array<atomic<i32>>;
// Fluence of the Bar and of the Sun, which have no colour in the solve.
@group(0) @binding(17) var<storage, read> outside_result : array<vec4f>;
// The light that the needles of Trail Fog catch, times its density.
@group(0) @binding(18) var fog_out : texture_storage_2d<rgba16float, write>;
@group(0) @binding(19) var fog_texture : texture_2d<f32>;

/// Everything here that reads light reads the last solve's.
fn on_light(uv: vec2f) -> vec2f { return uv + u.shift.zw / vec2f(u.grid.xy); }
/// The place in the world that the middle of a pixel is at.
fn pixel_uv(pixel: vec2u) -> vec2f {
    return (vec2f(pixel) + 0.5 - u.shift.xy) / vec2f(u.grid.xy);
}

const DEPOSITS : i32 = 6;
// 2^10 counts per particle, more or less: a pixel can hold a couple of million
// before it wraps.
const DEPOSIT_SCALE : f32 = 1024.0;
// A deposit counts particles this wide, so that bigger ones weigh more and an
// ordinary one weighs about 1.
const ORDINARY_WIDTH : f32 = 1.0 / 256.0;
// How many particles are surveyed, at most. In step with lightView.ts.
const SURVEYED : u32 = 65536u;
// The average trail is taken over at most 128 x 128 pixels, for the same reason,
// which with the clamp keeps its sum in u32.
const TRAIL_SAMPLES : i32 = 128;
const TRAIL_SCALE : f32 = 1048576.0;
const TRAIL_MAX : f32 = 0.1;
// Trails fainter than this on average are a world that is mostly empty, and
// scaling them up to ordinary strength would only be amplifying noise.
const TRAIL_FLOOR : f32 = 0.0003;
// frameAssembly.wgsl's, so that a wall blocks light where it looks solid.
const FIELD_OVERLAY_GAIN : f32 = 40.0;

@compute @workgroup_size(256)
fn survey(@builtin(global_invocation_id) gid: vec3u) {
    let count = u32(u.grid.z);
    if (gid.x >= min(count, SURVEYED)) { return; }
    // One particle at random out of each stride. Every n-th would do if cohorts
    // were not dealt out by index too.
    let stride = max(1u, count / SURVEYED);
    let index = gid.x * stride + ((gid.x * 2654435769u) >> 8u) % stride;
    let e = load_entity(index);
    if (e_is_dead(e)) { return; }
    for (var k = 0; k < 2; k++) {
        let signal = signal_of(k);
        if (!is_ranked(signal)) { continue; }
        let bin = min(i32(raw_signal(signal, e, index) * f32(SIGNAL_BINS)), SIGNAL_BINS - 1);
        atomicAdd(&stats[k * SIGNAL_BINS + max(bin, 0)], 1u);
    }
}

/// Where a particle falls between the four pixels around it.
struct Place { corner : vec2f, f : vec2f, }
fn grid_place(e: Entity) -> Place {
    let at = world_to_uv(e_pos(e), u.canvas_res.xy) * vec2f(u.grid.xy) - 0.5 + u.shift.xy;
    return Place(floor(at), fract(at));
}
/// A pixel round the back of a Wrap world, if the grid is moved over its seam.
fn come_round(pixel: vec2i) -> vec2i {
    return select(pixel, (pixel + u.grid.xy) % u.grid.xy, u.bar.w != 0.0);
}
fn corner_share(at: Place, o: vec2f) -> f32 {
    return mix(1.0 - at.f.x, at.f.x, o.x) * mix(1.0 - at.f.y, at.f.y, o.y);
}
fn deposit_bulk(e: Entity) -> f32 { return DEPOSIT_SCALE * 2.0 * e_size(e) / ORDINARY_WIDTH; }

/// Extinction per world unit, for each particle's worth of deposit in a pixel.
fn shadow_scale() -> f32 {
    let pixel = 2.0 * world_half_extent_from_res(u.canvas_res.xy) / vec2f(u.grid.xy);
    return u.medium.y * ORDINARY_WIDTH / (pixel.x * pixel.y);
}
/// Extinction of the painted wall that pushes this way.
fn wall_density(push: vec2f) -> f32 {
    let solid = 1.0 - exp(-FIELD_OVERLAY_GAIN * length(push));
    // Squared: the faint skirt of a stroke should not fog the air beside it.
    return u.medium.z * solid * solid;
}

@compute @workgroup_size(256)
fn splat(@builtin(global_invocation_id) gid: vec3u) {
    if (gid.x >= u32(u.grid.z)) { return; }
    let e = load_entity(gid.x);
    if (e_is_dead(e)) { return; }

    let at = grid_place(e);
    let entry = u.swatches[clamp(e_config_index(e), 0, SWATCH_COLOR_COUNT - 1)];
    let glow = particle_glow(e, gid.x);
    let beamed = u.finish.w != 0.0;
    let bulk = deposit_bulk(e);
    let color = glow * emitted(particle_color(e, u.grid.w, entry));
    // One at rest faces nowhere, and shines all round.
    let facing = color.x * e_vel(e) / max(length(e_vel(e)), 1e-20);

    // Spread over the four pixels around it, so a particle drifting across the
    // grid slides rather than hops.
    for (var k = 0u; k < 4u; k++) {
        let o = strip_corner(k);
        let pixel = come_round(vec2i(at.corner + o));
        if (any(pixel < vec2i(0)) || any(pixel >= u.grid.xy)) { continue; }
        let w = corner_share(at, o) * bulk;
        let i = DEPOSITS * (pixel.y * u.grid.x + pixel.x);
        atomicAdd(&deposits[i + 3], i32(w));
        // Most particles are dark, and an atomic is the dear part of this loop.
        if (glow > 0.0) {
            atomicAdd(&deposits[i], i32(color.x * w));
            atomicAdd(&deposits[i + 1], i32(color.y * w));
            atomicAdd(&deposits[i + 2], i32(color.z * w));
            if (beamed) {
                atomicAdd(&deposits[i + 4], i32(facing.x * w));
                atomicAdd(&deposits[i + 5], i32(facing.y * w));
            }
        }
    }
}

@compute @workgroup_size(1)
fn measure() {
    // Followed slowly, as an eye adjusts: a population that grows excited all at
    // once flares before its ranks catch up with it. But a signal newly chosen
    // has no past to be eased from.
    let surveyed = 1u + u32(signal_of(0)) + 64u * u32(signal_of(1));
    let before = atomicExchange(&stats[STAT_SURVEYED], surveyed);
    for (var k = 0; k < 2; k++) {
        // Nor is Light Received, which lags already (see `memory`): two delays in
        // one loop, and the whole population pulses together.
        let ease = select(1.0, u.camera.w, before == surveyed && signal_of(k) != SIGNAL_LIGHT);
        var counts : array<f32, SIGNAL_BINS>;
        var total = 0.0;
        for (var i = 0; i < SIGNAL_BINS; i++) {
            counts[i] = f32(atomicExchange(&stats[k * SIGNAL_BINS + i], 0u));
            total += counts[i];
        }
        if (total == 0.0) { continue; }
        var below = 0.0;
        let table = k * (SIGNAL_BINS + 1);
        for (var i = 0; i <= SIGNAL_BINS; i++) {
            ranks[table + i] = mix(ranks[table + i], below / total, ease);
            if (i < SIGNAL_BINS) { below += counts[i]; }
        }
    }

    let sum = f32(atomicExchange(&stats[STAT_TRAIL_SUM], 0u)) / TRAIL_SCALE;
    let count = atomicExchange(&stats[STAT_TRAIL_COUNT], 0u);
    if (count == 0u) { return; }
    let mean = bitcast<f32>(atomicLoad(&stats[STAT_TRAIL_MEAN]));
    // Exactly zero is a buffer nobody has written yet.
    let eased = mix(mean, sum / f32(count), select(u.camera.w, 1.0, mean == 0.0));
    atomicStore(&stats[STAT_TRAIL_MEAN], bitcast<u32>(eased));
}

@compute @workgroup_size(8, 8)
fn resolve(@builtin(global_invocation_id) gid: vec3u) {
    if (any(vec2i(gid.xy) >= u.grid.xy)) { return; }
    let i = i32(gid.y) * u.grid.x + i32(gid.x);
    let at = DEPOSITS * i;
    let sum = vec4f(f32(atomicExchange(&deposits[at], 0)),
                    f32(atomicExchange(&deposits[at + 1], 0)),
                    f32(atomicExchange(&deposits[at + 2], 0)),
                    f32(atomicExchange(&deposits[at + 3], 0))) / DEPOSIT_SCALE;

    // Extinction is particles per unit area times how wide a shadow each casts.
    // Light and shadow come from the same matter: a pixel's source colour is its
    // glow averaged over everything in it that stops light, haze included.
    let shadow = shadow_scale();
    let uv = pixel_uv(gid.xy);
    let push = textureSampleLevel(field_texture, light_sampler, uv, 0.0).rg;
    let wall = wall_density(push);
    var now = vec4f(sum.xyz * shadow, u.medium.x + sum.w * shadow + wall);
    if (u.look.z > 0.0 && wall > 0.0) {
        // A glowing wall is coloured by which way it pushes.
        let own = hsv2rgb(vec3f(atan2(push.y, push.x) / (2.0 * PI), SIGNAL_SATURATION, 1.0));
        now += vec4f(u.look.z * wall * emitted(mix(own, u.tint.rgb, u.tint.w)), 0.0);
    }
    // Here and not when the light is drawn, so that light given back by `bounce`,
    // which has been through this once, is not made stronger again.
    now = vec4f(now.xyz * u.light.x, now.w);

    // Eased, by default over a couple of frames: signals are noisy, and a particle
    // on the edge of a band blinks, which one sprite hides and the air it lights
    // does not. Eased over many, it is Afterglow. A scene with no extinction, not
    // even haze, is one with no past: new, or cleared because the world was reset.
    let taken = select(u.finish.x, 1.0, scene[i].w == 0.0);
    let before = vec4f(scene[i].xyz * scene[i].w, scene[i].w);
    let eased = mix(before, now, taken);
    scene[i] = vec4f(eased.xyz / max(eased.w, 1e-9), eased.w);

    // Which way the pixel faces is the average heading of its light, so lamps going
    // all ways, or beside a glowing wall, come out shining all round. Eased as the
    // light is, by weighing it with the light it goes with.
    var facing = vec2f(0.0);
    let full = u.finish.w;
    if (full != 0.0) {
        let headings = vec2f(f32(atomicExchange(&deposits[at + 4], 0)),
                             f32(atomicExchange(&deposits[at + 5], 0))) / DEPOSIT_SCALE;
        let last = vectors[i].zw * length(vectors[i].zw) / (full * abs(full));
        let heading = mix(last * before.x, u.light.x * headings * shadow, taken) / max(eased.x, 1e-9);
        // Its length is how far they agree. In most crowds that is about a third,
        // which would leave hardly a beam: the root makes more of it.
        let agreement = min(length(heading), 1.0);
        facing = full * sqrt(agreement) * heading / max(length(heading), 1e-9);
    }

    var flow = textureSampleLevel(canvas_texture, light_sampler, uv, 0.0).xy;
    if (u.fog.x > 0.0) {
        // One look would miss trails finer than a pixel of the grid, which hardly
        // shows in how they turn a hue, and in fog leaves gaps.
        flow = vec2f(0.0);
        for (var k = 0u; k < 4u; k++) {
            let at = uv + 0.5 * (strip_corner(k) - 0.5) / vec2f(u.grid.xy);
            flow += 0.25 * textureSampleLevel(canvas_texture, light_sampler, at, 0.0).xy;
        }
    }
    flow /= CANVAS_VALUE_SCALE;
    let every = max(vec2i(1), u.grid.xy / TRAIL_SAMPLES);
    if (all(vec2i(gid.xy) % every == vec2i(0))) {
        atomicAdd(&stats[STAT_TRAIL_SUM], u32(min(length(flow), TRAIL_MAX) * TRAIL_SCALE));
        atomicAdd(&stats[STAT_TRAIL_COUNT], 1u);
    }
    // Trail strength differs tenfold between presets, so Hue Drag and Trail Fog are in
    // average trails: a setting then means about the same in every one.
    let average = max(bitcast<f32>(atomicLoad(&stats[STAT_TRAIL_MEAN])), TRAIL_FLOOR);
    vectors[i] = vec4f(flow / average, facing);
    textureStore(matter_out, vec2i(gid.xy), vec4f(scene[i].w, 0.0, 0.0, 0.0));
}

// ---------------------------------------------------------------------------
// Bounce Light: matter gives back some of the light that reached it last solve,
// in its own colour. One bounce per solve, and so all of them before long.
// ---------------------------------------------------------------------------

// The most that is ever given back. Turning a saturated hue can take it out of
// range, and clipping it then adds up to a third: this times that is still below
// one, so light going round and round always dies away.
const MAX_ALBEDO : f32 = 0.7;

@compute @workgroup_size(256)
fn colors(@builtin(global_invocation_id) gid: vec3u) {
    if (gid.x >= u32(u.grid.z)) { return; }
    let e = load_entity(gid.x);
    if (e_is_dead(e)) { return; }
    let at = grid_place(e);
    let entry = u.swatches[clamp(e_config_index(e), 0, SWATCH_COLOR_COUNT - 1)];
    // As the sprites have it.
    let color = mix(vec3f(1.0), particle_color(e, u.grid.w, entry), u.matter.z);
    for (var k = 0u; k < 4u; k++) {
        let o = strip_corner(k);
        let pixel = come_round(vec2i(at.corner + o));
        if (any(pixel < vec2i(0)) || any(pixel >= u.grid.xy)) { continue; }
        let share = vec3i(color * corner_share(at, o) * deposit_bulk(e));
        let i = 3 * (pixel.y * u.grid.x + pixel.x);
        atomicAdd(&bodies[i], share.x);
        atomicAdd(&bodies[i + 1], share.y);
        atomicAdd(&bodies[i + 2], share.z);
    }
}

@compute @workgroup_size(8, 8)
fn bounce(@builtin(global_invocation_id) gid: vec3u) {
    if (any(vec2i(gid.xy) >= u.grid.xy)) { return; }
    give_back(gid.xy, vec3f(0.0));
}

/// Fog gives back what its needles CATCH, not what goes by. Light slipping along them
/// is neither stopped nor given back; if it were given back all the same, there would
/// be more light than before, and it would grow for ever.
@compute @workgroup_size(8, 8)
fn bounce_fog(@builtin(global_invocation_id) gid: vec3u) {
    if (any(vec2i(gid.xy) >= u.grid.xy)) { return; }
    let caught = textureSampleLevel(fog_texture, light_sampler, on_light(pixel_uv(gid.xy)), 0.0).rgb;
    give_back(gid.xy, FOG_EXTINCTION * caught);
}

/// `caught` is what fog adds: light stopped per world unit, as `matter * light` is.
fn give_back(pixel: vec2u, caught: vec3f) {
    let i = i32(pixel.y) * u.grid.x + i32(pixel.x);
    let sum = vec3f(f32(atomicExchange(&bodies[3 * i], 0)),
                    f32(atomicExchange(&bodies[3 * i + 1], 0)),
                    f32(atomicExchange(&bodies[3 * i + 2], 0))) / DEPOSIT_SCALE;
    let uv = pixel_uv(pixel);
    // Walls are white. Haze gives back nothing, or it would fill every shadow.
    let wall = wall_density(textureSampleLevel(field_texture, light_sampler, uv, 0.0).rg);
    let matter = sum * shadow_scale() + wall;
    let light = textureSampleLevel(light_texture, light_sampler, on_light(uv), 0.0).rgb;
    // Taken up as slowly as the rest of the scene is, which it is eased along with
    // from here on. `resolve` has already divided by the extinction.
    let given = rgb_to_yc(MAX_ALBEDO * u.finish.y * u.finish.x * (matter * light + caught))
        / max(scene[i].w, 1e-9);
    let before = scene[i].x;
    scene[i] += vec4f(given, 0.0);
    // Only lamps face a way, so the more of this there is the less the pixel does.
    // The root is `resolve`'s, which undoes it next time.
    vectors[i] = vec4f(vectors[i].xy, vectors[i].zw * sqrt(before / max(scene[i].x, 1e-9)));
}

/// The light at a pixel: a half from each of the solve's two passes.
fn solved(i: i32) -> vec4f { return result[i] + result[i + u.grid.x * u.grid.y]; }
fn solved_outside(i: i32) -> vec4f {
    return outside_result[i] + outside_result[i + u.grid.x * u.grid.y];
}

/// `fixed` is what the static lights bring, in rgb, and how bright that is.
fn finish_pixel(pixel: vec2i, i: i32, fixed: vec4f) {
    // Fluence runs to 2 pi times the source; stored so that 1 is "surrounded".
    let light = solved(i).xyz / (2.0 * PI);

    // How bright it has been here lately, for particles that glow by the light
    // they are in. Over a second or so, because that is a loop: with no delay in
    // it, everyone would answer everyone else's light by strobing. Not at all
    // while paused, or the loop would go on without the simulation.
    memory[i] = mix(memory[i], max(light.x, 0.0) + fixed.w, u.finish.z);
    textureStore(light_out, pixel, vec4f(max(yc_to_rgb(light), vec3f(0.0)) + fixed.rgb, memory[i]));
}

@compute @workgroup_size(8, 8)
fn finish(@builtin(global_invocation_id) gid: vec3u) {
    if (any(vec2i(gid.xy) >= u.grid.xy)) { return; }
    finish_pixel(vec2i(gid.xy), i32(gid.y) * u.grid.x + i32(gid.x), vec4f(0.0));
}

fn outside_light(at: vec2f) -> vec4f {
    let color = (at.x * u.bar.rgb + at.y * u.sun.rgb) / (2.0 * PI);
    return vec4f(color, dot(color, vec3f(1.0 / 3.0)));
}

@compute @workgroup_size(8, 8)
fn finish_lit(@builtin(global_invocation_id) gid: vec3u) {
    if (any(vec2i(gid.xy) >= u.grid.xy)) { return; }
    let i = i32(gid.y) * u.grid.x + i32(gid.x);
    finish_pixel(vec2i(gid.xy), i, outside_light(solved_outside(i).xy));
}

/// `fixed` as fog shows it. The solve works that out for how bright the light is,
/// and its colour goes along.
fn show_fog(pixel: vec2i, i: i32, fixed: vec3f) {
    let light = solved(i) / (2.0 * PI);
    let color = max(yc_to_rgb(light.xyz * (light.w / max(light.x, 1e-9))), vec3f(0.0));
    textureStore(fog_out, pixel, vec4f(fog_density(vectors[i].xy, u.fog.xyz) * (color + fixed), 1.0));
}

@compute @workgroup_size(8, 8)
fn finish_fog(@builtin(global_invocation_id) gid: vec3u) {
    if (any(vec2i(gid.xy) >= u.grid.xy)) { return; }
    let i = i32(gid.y) * u.grid.x + i32(gid.x);
    finish_pixel(vec2i(gid.xy), i, vec4f(0.0));
    show_fog(vec2i(gid.xy), i, vec3f(0.0));
}

@compute @workgroup_size(8, 8)
fn finish_lit_fog(@builtin(global_invocation_id) gid: vec3u) {
    if (any(vec2i(gid.xy) >= u.grid.xy)) { return; }
    let i = i32(gid.y) * u.grid.x + i32(gid.x);
    finish_pixel(vec2i(gid.xy), i, outside_light(solved_outside(i).xy));
    show_fog(vec2i(gid.xy), i, outside_light(solved_outside(i).zw).rgb);
}
