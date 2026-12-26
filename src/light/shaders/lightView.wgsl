// Light view, drawn: the lit air, then every particle on top of it.
//
// The light was solved on the world, at the grid's resolution; the particles are
// drawn here at the screen's. So zooming in keeps them sharp while the glow
// around them stays smooth, and neither moves when the camera does.
//
// Emits LINEAR HDR like every camera mode -- brightness, bloom and the tone
// curve belong to the assembler.
#include "common.wgsl"
#include "fullscreenQuad.wgsl"
#include "lightCommon.wgsl"

@group(0) @binding(0) var<uniform> u : LightUniforms;
@group(0) @binding(1) var light_texture : texture_2d<f32>;
@group(0) @binding(2) var matter_texture : texture_2d<f32>;
@group(0) @binding(3) var light_sampler : sampler;
@group(0) @binding(4) var<storage, read> entities : array<vec4f>;
#include "entityLoad.wgsl"
@group(0) @binding(5) var<storage, read> ranks : array<f32, RANK_WORDS>;
@group(0) @binding(6) var canvas_texture : texture_2d<f32>;
@group(0) @binding(7) var fog_texture : texture_2d<f32>;

/// The solve is done by now, so this is where it had the grid.
fn on_light(uv: vec2f) -> vec2f { return uv + u.shift.xy / vec2f(u.grid.xy); }

@fragment
fn fs_air(in: FsQuadVsOut) -> @location(0) vec4f {
    let uv = screen_ndc_to_canvas_uv(in.uv * 2.0 - 1.0, u.canvas_res.xy, u.canvas_res.zw,
                                     u.camera.xy, u.camera.z);
    if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) { return vec4f(0.0, 0.0, 0.0, 1.0); }
    let light = textureSampleLevel(light_texture, light_sampler, on_light(uv), 0.0).rgb;
    return vec4f(u.light.y * light, 1.0);
}

/// `fs_air`, and Trail Fog.
@fragment
fn fs_air_fog(in: FsQuadVsOut) -> @location(0) vec4f {
    let uv = screen_ndc_to_canvas_uv(in.uv * 2.0 - 1.0, u.canvas_res.xy, u.canvas_res.zw,
                                     u.camera.xy, u.camera.z);
    if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) { return vec4f(0.0, 0.0, 0.0, 1.0); }
    let light = textureSampleLevel(light_texture, light_sampler, on_light(uv), 0.0).rgb;
    let fog = textureSampleLevel(fog_texture, light_sampler, on_light(uv), 0.0).rgb;
    return vec4f(u.light.y * light + u.look.y * fog, 1.0);
}

struct SpriteOut {
    @builtin(position) clip : vec4f,
    @location(0) uv : vec2f,
    @location(1) @interpolate(flat) color : vec3f,
}

@vertex
fn vs_sprite(@builtin(vertex_index) vertex_id: u32,
             @builtin(instance_index) instance_id: u32) -> SpriteOut {
    let e = load_entity(instance_id);
    var out : SpriteOut;
    // An empty clip volume: see camBrush.wgsl on culling the dead here.
    if (e_is_dead(e)) { return out; }

    let entry = u.swatches[clamp(e_config_index(e), 0, SWATCH_COLOR_COUNT - 1)];
    let own = particle_color(e, u.grid.w, entry);
    let glow = particle_glow(e, instance_id);
    let uv = world_to_uv(e_pos(e), u.canvas_res.xy);
    let light = textureSampleLevel(light_texture, light_sampler, on_light(uv), 0.0).rgb;
    // A lamp shows its own colour. Matter shows the light it catches, and by
    // default is half white, so that light which has been turned to another hue
    // still shows as that hue on whatever it lands on.
    out.color = (u.matter.w + u.matter.x * glow) * own
        + u.matter.y * light * mix(vec3f(1.0), own, u.matter.z);

    // No velocity frame, unlike camBrush.wgsl: the kernel is round.
    let corner = strip_corner(vertex_id);
    let offset = (corner * 2.0 - 1.0) * e_size(e) * u.look.w;
    out.clip = vec4f(world_to_screen_ndc(e_pos(e) + offset, u.canvas_res.xy, u.canvas_res.zw,
                                         u.camera.xy, u.camera.z), 0.0, 1.0);
    out.uv = corner;
    return out;
}

@fragment
fn fs_sprite(in: SpriteOut) -> @location(0) vec4f {
    let d = in.uv - 0.5;
    let r2 = dot(d, d);
    if (r2 > 0.25) { discard; }
    // camBrush.wgsl's gaussian, sigma 0.163.
    const S2 : f32 = 0.163 * 0.163;
    return vec4f(in.color * exp(-r2 / (2.0 * S2)) / (2.0 * PI * S2), 1.0);
}
