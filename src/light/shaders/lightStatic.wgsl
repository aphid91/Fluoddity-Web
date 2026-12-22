// The static lights: the Bar and the Sun, which are not particles and need not be
// inside the world.
//
// They are not part of the solve. Its grid ends where the world does, so it has
// nowhere to put a light outside, and its shortest rays have eight directions,
// which is no way to draw a hard shadow. But light only adds, so each can be done
// on its own and summed.
//
// A light is a few points, and each point takes two steps:
//
//   march  one ray per invocation goes out across the world, writing down at every
//          step how much light has got that far: a map in polar coordinates
//   shine  every pixel looks itself up in that map
//
// So a point costs a few reads per pixel, not a walk back to the light from each.
// beams.ts places the points. There are no laps round a Wrap world: a light
// enters it once, from outside.
#include "common.wgsl"
#include "lightColor.wgsl"

struct Beam {
    // xy: where it is, in the world   z: the middle of its fan   w: half its spread
    fan    : vec4f,
    // x: where the world begins along a ray   y: where it ends   z: power   w: blur
    reach  : vec4f,
    // rgb   a: 1 for the first point of the frame, which starts the sum over
    color  : vec4f,
    // xy: the world's half extent   zw: the light grid's size
    world  : vec4f,
}

@group(0) @binding(0) var<uniform> beam : Beam;
// x: extinction per world unit   yz: radians of hue per world unit in x and in y
@group(0) @binding(1) var matter_texture : texture_2d<f32>;
// Repeats in x, where a full circle of rays meets itself, and clamps in y.
@group(0) @binding(2) var map_sampler : sampler;
// (t, u) as in lightSolve.wgsl: how much gets there, and how far its hue has turned.
@group(0) @binding(3) var map_out : texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var map_texture : texture_2d<f32>;
// Per pixel, (Y, C), on the scale where 1 is "surrounded by lamps".
@group(0) @binding(5) var<storage, read_write> static_light : array<vec4f>;

@compute @workgroup_size(64)
fn march(@builtin(global_invocation_id) gid: vec3u) {
    let size = textureDimensions(map_out);
    if (gid.x >= size.x) { return; }
    let angle = beam.fan.z + beam.fan.w * (2.0 * (f32(gid.x) + 0.5) / f32(size.x) - 1.0);
    let ahead = vec2f(cos(angle), sin(angle));
    let stride = (beam.reach.y - beam.reach.x) / f32(size.y);
    var depth = 0.0;
    var turn = 0.0;
    for (var k = 0u; k < size.y; k++) {
        let p = beam.fan.xy + ahead * (beam.reach.x + (f32(k) + 0.5) * stride);
        let uv = p / (2.0 * beam.world.xy) + 0.5;
        var here = vec3f(0.0);
        // Outside the world there is nothing, not even haze.
        if (all(uv >= vec2f(0.0)) && all(uv <= vec2f(1.0))) {
            here = textureSampleLevel(matter_texture, map_sampler, uv, 0.0).xyz;
        }
        // Half of this step to its middle, which is what is written down, and half
        // to go on from.
        let half_depth = 0.5 * stride * here.x;
        let half_turn = 0.5 * stride * dot(here.yz, ahead);
        depth += half_depth;
        turn += half_turn;
        let t = exp(-depth);
        textureStore(map_out, vec2u(gid.x, k), vec4f(t, t * cos(turn), t * sin(turn), 0.0));
        depth += half_depth;
        turn += half_turn;
    }
}

@compute @workgroup_size(8, 8)
fn shine(@builtin(global_invocation_id) gid: vec3u) {
    let grid = vec2u(beam.world.zw);
    if (any(gid.xy >= grid)) { return; }
    let uv = (vec2f(gid.xy) + 0.5) / beam.world.zw;
    let offset = (uv - 0.5) * 2.0 * beam.world.xy - beam.fan.xy;
    let r = length(offset);
    // How far round the fan, going whichever way is nearer.
    let turns = (atan2(offset.y, offset.x) - beam.fan.z) / (2.0 * PI);
    let around = (turns - round(turns)) * PI / beam.fan.w + 0.5;
    let along = (r - beam.reach.x) / (beam.reach.y - beam.reach.x);
    let T = textureSampleLevel(map_texture, map_sampler, vec2f(around, along), 0.0).xyz;

    let c = rgb_to_yc(beam.color.rgb);
    let turned = vec2f(T.y * c.y - T.z * c.z, T.y * c.z + T.z * c.y);
    let light = beam.reach.z / length(vec2f(r, beam.reach.w)) * vec3f(T.x * c.x, turned);
    let i = gid.y * grid.x + gid.x;
    let before = select(static_light[i].xyz, vec3f(0.0), beam.color.a == 1.0);
    static_light[i] = vec4f(before + light, 0.0);
}
