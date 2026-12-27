// ============================================================================
// lightSolve.wgsl -- every pixel's light from every other, exactly once each.
//
// Reciprocal holographic radiance cascades: the method is Orion Reed's
// (github.com/OrionReed/radiance), this implementation is ours. It differs in
// what it carries (hue as an angle that the trail field turns) and in its world
// (any aspect, and a torus).
//
// THE IDEA. A ray segment is three numbers: the light leaving its far end (F),
// the light leaving its near end (B), and what it lets through (T). Two
// segments end to end make a longer one:
//
//     F = q.F + q.T p.F      B = p.B + p.T q.B      T = p.T q.T
//
// so rays of length 2, 4, 8 ... are built by joining, each level twice as long
// and with twice the slopes. `up` does that. `down` runs it BACKWARDS, handing
// every segment the light that arrives at its two ends, until the segments are
// one pixel long. No marching, no noise, and the cost does not depend on what
// is in the scene.
//
// WHY BACKWARDS IS THE WHOLE TRICK. Let E sum, over all pairs of pixels, the
// light of one times the light of the other times what the air between them lets
// through. `up` computes E, so `down` is its derivative -- backpropagation --
// and dE/d(light) at a pixel is what ARRIVES there: the fluence.
//
// COLOUR IS (Y, C): a brightness and a complex number whose angle is the hue.
// T is then (t, u): t dims, and u dims AND TURNS. Turning by the line integral
// of the trail field is Hue Drag. It must turn the other way for light going
// the other way, which is the `turn_back` in B: that one conjugate keeps `down`
// the exact derivative of `up`.
//
// LAMPS MAY FACE A WAY (Headlights). What leaves a pixel then depends on the ray
// it leaves along, which costs nothing here: F and B were never the same light to
// begin with, and what ARRIVES is summed whatever sent it. The shortest rays have
// eight directions and longer ones blend their neighbours, so a beam cannot be
// much narrower than 45 degrees.
//
// THE STATIC LIGHTS COME IN AT THE EDGE. The solve needs a rim outside the last
// pixels anyway, opaque so that nothing comes back round; it may as well glow. The
// Bar glows along part of it, all ways alike. The Sun glows along all of it, one
// way only: rays carry just how much of the rim they SEE, and the direction is put
// in where they hand it over, by weighing that with the Sun's own table instead of
// `cones`. The hand-over is where a direction is known as finely as the distance
// calls for, which is the same bargain the rest of the solve makes. Both are plain
// numbers beside the light, one each: Hue Drag leaves them alone, and their colour
// is put on at the end. With both off, OUTSIDE compiles all of it away.
//
// HOST SIDE: lightSolver.ts (buffers, dispatch order), lightMath.ts (weights).
// ============================================================================

#include "lightFog.wgsl"

struct Params {
    // x: length   y: pass (0 travels +x, 1 travels +y)   z: cols   w: rows
    level : vec4i,
    // x: rays (or pixels) to compute   y: this is the longest level
    // z: where the PARENT level's weights start in `cones`   w: how long that is
    work  : vec4i,
    // xy: half-step lengths, flat and steep, in columns   zw: a pixel's size in
    // world units, along the columns and across them
    shape : vec4f,
}
struct Frame {
    world : vec4i,   // x: 1 when the world wraps   yzw: reserved
    // xy: radians of hue a pixel step turns in x and in y, in an ordinary trail
    // z: grain of the fog   w: reserved
    trail : vec4f,
    fog   : vec4f,   // xyz: as `fog_density` has it   w: reserved
}

@group(0) @binding(0) var<storage, read> scene : array<vec4f>;      // Y, C, extinction per world unit
@group(0) @binding(1) var<storage, read> vectors : array<vec4f>;    // xy: the trail field, in ordinary trails   zw: `facing`
@group(0) @binding(2) var<uniform> params : Params;
@group(0) @binding(3) var<uniform> frame : Frame;
@group(0) @binding(4) var<storage, read> cones : array<f32>;
@group(0) @binding(5) var<storage, read> kept_in : array<u32>;
@group(0) @binding(6) var<storage, read> other_in : array<u32>;
@group(0) @binding(7) var<storage, read_write> kept_out : array<u32>;
@group(0) @binding(8) var<storage, read_write> other_out : array<u32>;
@group(0) @binding(9) var<storage, read> arriving_in : array<u32>;
@group(0) @binding(10) var<storage, read_write> arriving_out : array<u32>;
@group(0) @binding(11) var<storage, read_write> result : array<vec4f>;  // xyz: fluence   w: how brightly fog shows it
// The static lights, laid out by edgeLights.ts.
@group(0) @binding(12) var<storage, read> outside : array<f32>;
@group(0) @binding(13) var<storage, read_write> outside_result : array<vec4f>;  // fluence of the Bar, and of the Sun; and as fog shows them

/// Whether there are static lights. They do not go round a Wrap world, and while
/// there are any, nor does anything else: the rim is in the way.
override OUTSIDE : bool = false;

/// Whether trails are a fog.
override FOG : bool = false;

// How many times round a Wrap world light is followed. The haze has all but
// extinguished it by then; a hard stop would show as a step at the world's seam.
const LAPS : i32 = 4;

// Arriving light rides this far above its real value. It is a dim number times a
// small angle, which fp16 would otherwise flush.
const ARRIVING_SCALE : f32 = 64.0;

fn kept_words() -> i32 { return select(3, 4, OUTSIDE); }
fn other_words() -> i32 { return select(2, 3, OUTSIDE); }
fn arriving_words() -> i32 { return select(3, 5, OUTSIDE); }

fn cols() -> i32 { return params.level.z; }
fn rows() -> i32 { return params.level.w; }
fn wraps() -> bool { return frame.world.x != 0; }

// One extra row past the last is the world's edge: opaque and dark, so a ray
// that leaves the top cannot come back in at the bottom. A Wrap world drops it.
fn wrap_rows() -> i32 { return select(rows() + 1, rows(), wraps()); }
fn wrap_row(row: i32) -> i32 {
    let period = wrap_rows();
    return ((row % period) + period) % period;
}

fn slot(length: i32, block: i32, rise: i32, row: i32) -> i32 {
    return (block * (2 * length + 1) + rise + length) * (rows() + 1) + row;
}

struct RayId { block : i32, rise : i32, row : i32, }
fn ray_id(index: i32, length: i32) -> RayId {
    let rest = index / (rows() + 1);
    return RayId(rest / (2 * length + 1), rest % (2 * length + 1) - length, index % (rows() + 1));
}

// ---------------------------------------------------------------------------
// The algebra
// ---------------------------------------------------------------------------

fn cmul(a: vec2f, b: vec2f) -> vec2f { return vec2f(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x); }
fn conj(a: vec2f) -> vec2f { return vec2f(a.x, -a.y); }

/// Light `c` after passing through `T`, travelling the way `T` was measured.
fn through(T: vec3f, c: vec3f) -> vec3f { return vec3f(T.x * c.x, cmul(T.yz, c.yz)); }
/// `T` for light going the other way: dims the same, turns the other way.
fn turn_back(T: vec3f) -> vec3f { return vec3f(T.xy, -T.z); }

// SF and SB are F and B for the Bar, in x, and for how much of the rim is seen.
struct Ray { F : vec3f, B : vec3f, T : vec3f, SF : vec2f, SB : vec2f, }
fn join(p: Ray, q: Ray) -> Ray {
    var r = Ray(q.F + through(q.T, p.F),
                p.B + through(turn_back(p.T), q.B),
                vec3f(p.T.x * q.T.x, cmul(p.T.yz, q.T.yz)), vec2f(0.0), vec2f(0.0));
    if (OUTSIDE) {
        r.SF = q.SF + q.T.x * p.SF;
        r.SB = p.SB + p.T.x * q.SB;
    }
    return r;
}

// ---------------------------------------------------------------------------
// Storage. fp16 throughout.
// ---------------------------------------------------------------------------

struct Kept { light : vec3f, T : vec3f, S : vec2f, }
fn read_kept(index: i32) -> Kept {
    let i = index * kept_words();
    let m = unpack2x16float(kept_in[i + 1]);
    var k = Kept(vec3f(unpack2x16float(kept_in[i]), m.x),
                 vec3f(m.y, unpack2x16float(kept_in[i + 2])), vec2f(0.0));
    if (OUTSIDE) { k.S = unpack2x16float(kept_in[i + 3]); }
    return k;
}
struct Other { light : vec3f, S : vec2f, }
fn read_other(index: i32) -> Other {
    let i = index * other_words();
    var o = Other(vec3f(unpack2x16float(other_in[i]), unpack2x16float(other_in[i + 1]).x), vec2f(0.0));
    if (OUTSIDE) { o.S = unpack2x16float(other_in[i + 2]); }
    return o;
}

struct Arriving { near : vec3f, far : vec3f, outside_near : vec2f, outside_far : vec2f, }
fn read_arriving(index: i32) -> Arriving {
    let i = index * arriving_words();
    let b = unpack2x16float(arriving_in[i + 1]);
    var v = Arriving(vec3f(unpack2x16float(arriving_in[i]), b.x),
                     vec3f(b.y, unpack2x16float(arriving_in[i + 2])), vec2f(0.0), vec2f(0.0));
    if (OUTSIDE) {
        v.outside_near = unpack2x16float(arriving_in[i + 3]);
        v.outside_far = unpack2x16float(arriving_in[i + 4]);
    }
    return v;
}
fn write_arriving(index: i32, v: Arriving) {
    let i = index * arriving_words();
    arriving_out[i] = pack2x16float(v.near.xy);
    arriving_out[i + 1] = pack2x16float(vec2f(v.near.z, v.far.x));
    arriving_out[i + 2] = pack2x16float(v.far.yz);
    if (OUTSIDE) {
        arriving_out[i + 3] = pack2x16float(v.outside_near);
        arriving_out[i + 4] = pack2x16float(v.outside_far);
    }
}

// ---------------------------------------------------------------------------
// Trail Fog: the trail field as a medium of fine needles lying along it
// ---------------------------------------------------------------------------

/// How much of the needles light along the unit vector `d` meets, against its
/// average over all directions, which is 1. Grain 1 lays them along the trail, so
/// that light going the same way slips past and light crossing it is stopped; at
/// -1 they lie across it, and at 0 every way. **The same for `d` and `-d`**, which
/// is what lets `T` be one number for both ways along a ray.
///
/// It is also how brightly they show from above when lit from `d`: a needle
/// catches light from the side, as a hair does.
fn across_needles(trail: vec2f, d: vec2f) -> f32 {
    let along = dot(trail, d);
    let cos2 = 2.0 * along * along / max(dot(trail, trail), 1e-20) - 1.0;
    return 1.0 - frame.trail.z * select(0.0, cos2, dot(trail, trail) > 1e-20);
}

// ---------------------------------------------------------------------------
// The shortest rays cross ONE column, from its left edge to its right: half the
// way in the pixel they enter by, half in the one they leave by
// ---------------------------------------------------------------------------

struct Half {
    F      : vec3f,   // light leaving its far end, and its near one
    B      : vec3f,
    T      : vec3f,
    SF     : vec2f,   // the same for the Bar, and for how much of the rim is seen
    SB     : vec2f,
    length : f32,
    lit    : f32,     // the length again, each part weighed by how dim arriving light is by then
    share  : f32,     // how much of what stops light here is not fog, and so may glow
    needles : f32,    // `across_needles`, this way
}

/// How a lamp's light is shared out: what it gives off along `d`, against giving
/// off the same all round. `facing` points where it faces, and is as long as the
/// average cosine between its light and that. This is Henyey and Greenstein's
/// scattering curve in the plane, picked because it averages exactly 1 over the
/// circle, so aiming a lamp neither adds light nor loses it, but for the sixth at
/// most by which eight directions miss the average of the sharpest beams.
fn beam(facing: vec2f, d: vec2f) -> f32 {
    let g2 = dot(facing, facing);
    return (1.0 - g2) / (1.0 + g2 - 2.0 * dot(facing, d));
}

fn half_step(col: i32, rise: i32, row: i32) -> Half {
    if (row >= rows()) {
        // The rim. It is next to the first row as well as the last, and which of
        // them a ray is on its way to is which way it leans.
        var first = vec2f(0.0);
        var last = vec2f(0.0);
        if (OUTSIDE && rise != 0) {
            first = vec2f(outside[2 * params.work.w + col], 1.0);
            last = vec2f(outside[2 * params.work.w + cols() + col], 1.0);
        }
        return Half(vec3f(0.0), vec3f(0.0), vec3f(0.0), select(last, first, rise > 0),
                    select(first, last, rise > 0), 0.0, 0.0, 0.0, 0.0);
    }
    let i = grid_index(col, row);
    let s = scene[i];
    let steep = abs(rise);
    let length = select(params.shape.x, params.shape.y, steep == 1);
    let v = select(vectors[i].yxwz, vectors[i], params.level.y == 0);
    let ahead = normalize(vec2f(1.0, f32(rise)) * params.shape.zw);
    // Fog stops light and gives none off, so a lamp in it shines as it did.
    var density = s.w;
    var needles = 1.0;
    if (FOG) {
        needles = across_needles(v.xy, ahead);
        density += FOG_EXTINCTION * fog_density(v.xy, frame.fog.xyz) * needles;
    }
    let share = s.w / max(density, 1e-9);
    let depth = max(density * length * params.shape.z, 1e-6);
    let t = exp(-depth);
    // (1 - t) / depth, by series where the subtraction would lose it.
    var mean = (1.0 - t) / depth;
    if (depth < 0.05) { mean = 1.0 - depth * (0.5 - depth * (1.0 / 6.0 - depth / 24.0)); }
    // A LINE INTEGRAL OF A VECTOR FIELD DOES NOT CARE THAT THE PATH IS A
    // STAIRCASE: v.dx + v.dy adds up exactly along it, so no length enters here.
    let per_step = v.xy * select(frame.trail.yx, frame.trail.xy, params.level.y == 0);
    let angle = 0.5 * (per_step.x + f32(rise) * per_step.y);
    let light = s.xyz * (depth * mean * share);
    return Half(light * beam(v.zw, ahead), light * beam(v.zw, -ahead), t * vec3f(1.0, cos(angle), sin(angle)),
                vec2f(0.0), vec2f(0.0), length, length * mean, share, needles);
}

fn grid_index(col: i32, row: i32) -> i32 {
    // Texture order: grid row (y) times grid width, plus grid column (x).
    return select(col * rows() + row, row * cols() + col, params.level.y == 0);
}

fn step_ray(col: i32, rise: i32, row: i32) -> Ray {
    let p = half_step(col, rise, row);
    let q = half_step(col, rise, wrap_row(row + rise));
    return join(Ray(p.F, p.B, p.T, p.SF, p.SB), Ray(q.F, q.B, q.T, q.SF, q.SB));
}

fn join_weight(length: i32, rise: i32, bend: i32) -> f32 {
    if (abs(rise) > length || (rise - bend) % 2 != 0) { return 0.0; }
    return select(0.5, 1.0, bend == 0);
}

// ---------------------------------------------------------------------------
// up: join halves. Only the light a ray's SIBLING will want is kept for the way
// back down; the other end is needed by the next level up and then forgotten.
// ---------------------------------------------------------------------------

fn child(length: i32, block: i32, rise: i32, row: i32) -> Ray {
    if (length == 1) { return step_ray(block, rise, row); }
    let i = slot(length, block, rise, row);
    let k = read_kept(i);
    let o = read_other(i);
    if ((block & 1) == 0) { return Ray(k.light, o.light, k.T, k.S, o.S); }
    return Ray(o.light, k.light, k.T, o.S, k.S);
}

@compute @workgroup_size(256)
fn up(@builtin(global_invocation_id) gid: vec3u) {
    let index = i32(gid.x);
    if (index >= params.work.x) { return; }
    let length = params.level.x;
    let id = ray_id(index, length);
    if (id.row >= wrap_rows()) { return; }

    var sum = Ray(vec3f(0.0), vec3f(0.0), vec3f(0.0), vec2f(0.0), vec2f(0.0));
    for (var bend = -1; bend <= 1; bend++) {
        let w = join_weight(length, id.rise, bend);
        if (w == 0.0) { continue; }
        let a = (id.rise - bend) / 2;
        let r = join(child(length / 2, 2 * id.block, a, id.row),
                     child(length / 2, 2 * id.block + 1, id.rise - a, wrap_row(id.row + a)));
        sum = Ray(sum.F + w * r.F, sum.B + w * r.B, sum.T + w * r.T,
                  sum.SF + w * r.SF, sum.SB + w * r.SB);
    }
    let first = (id.block & 1) == 0;
    let kept = select(sum.B, sum.F, first);
    let other = select(sum.F, sum.B, first);
    let i = index * kept_words();
    kept_out[i] = pack2x16float(kept.xy);
    kept_out[i + 1] = pack2x16float(vec2f(kept.z, sum.T.x));
    kept_out[i + 2] = pack2x16float(sum.T.yz);
    let j = index * other_words();
    other_out[j] = pack2x16float(other.xy);
    other_out[j + 1] = pack2x16float(vec2f(other.z, 0.0));
    if (OUTSIDE) {
        kept_out[i + 3] = pack2x16float(select(sum.SB, sum.SF, first));
        other_out[j + 2] = pack2x16float(select(sum.SF, sum.SB, first));
    }
}

// ---------------------------------------------------------------------------
// around: a Wrap world only. A ray as long as the world ends where it began,
// `rise` rows over, so its own copies are its neighbours.
// ---------------------------------------------------------------------------

@compute @workgroup_size(256)
fn around(@builtin(global_invocation_id) gid: vec3u) {
    let index = i32(gid.x);
    if (index >= params.work.x) { return; }
    let length = params.level.x;
    let id = ray_id(index, length);
    if (id.row >= rows()) { return; }

    var near = vec3f(0.0);
    var far = vec3f(0.0);
    for (var lap = LAPS; lap >= 1; lap--) {
        let behind = slot(length, 0, id.rise, wrap_row(id.row - lap * id.rise));
        let ahead = slot(length, 0, id.rise, wrap_row(id.row + lap * id.rise));
        let b = read_kept(behind);
        near = b.light + through(b.T, near);
        far = read_other(ahead).light + through(turn_back(read_kept(ahead).T), far);
    }
    let w = cones[params.work.z + id.rise + length] * ARRIVING_SCALE;
    write_arriving(index, Arriving(w * near, w * far, vec2f(0.0), vec2f(0.0)));
}

// ---------------------------------------------------------------------------
// down: `up` in reverse. `near` is the light arriving at a segment's near end,
// `far` at its far end, both already weighted by the angle they come from.
// ---------------------------------------------------------------------------

fn sibling(length: i32, block: i32, rise: i32, row: i32) -> Kept {
    if (length == 1) {
        let r = step_ray(block, rise, row);
        let first = (block & 1) == 0;
        return Kept(select(r.B, r.F, first), r.T, select(r.SB, r.SF, first));
    }
    return read_kept(slot(length, block, rise, row));
}

/// What the Bar and the Sun weigh along a ray: `way` 0 going forward, 1 back.
fn weights(length: i32, rise: i32, way: i32) -> vec2f {
    let at = params.work.z + rise + length;
    return ARRIVING_SCALE * vec2f(cones[at], outside[way * params.work.w + at]);
}

fn parent(length: i32, block: i32, rise: i32, row: i32) -> Arriving {
    if (params.work.y == 1 && !wraps()) {
        // As long as the world is: its ends are on the rim.
        var arriving = Arriving(vec3f(0.0), vec3f(0.0), vec2f(0.0), vec2f(0.0));
        if (OUTSIDE) {
            let ends = 2 * params.work.w + 2 * cols();
            arriving.outside_near = weights(length, rise, 0)
                * vec2f(outside[ends + row], 1.0);
            arriving.outside_far = weights(length, rise, 1)
                * vec2f(outside[ends + rows() + 1 + wrap_row(row + rise)], 1.0);
        }
        return arriving;
    }
    return read_arriving(slot(length, block, rise, row));
}

@compute @workgroup_size(256)
fn down(@builtin(global_invocation_id) gid: vec3u) {
    let index = i32(gid.x);
    if (index >= params.work.x) { return; }
    let length = params.level.x;
    let id = ray_id(index, length);
    if (id.row >= wrap_rows()) { return; }

    let first = (id.block & 1) == 0;
    var out = Arriving(vec3f(0.0), vec3f(0.0), vec2f(0.0), vec2f(0.0));
    for (var bend = -1; bend <= 1; bend++) {
        let rise = 2 * id.rise + bend;
        let w = join_weight(2 * length, rise, bend);
        if (w == 0.0) { continue; }
        let cone = cones[params.work.z + rise + 2 * length] * ARRIVING_SCALE;
        if (first) {
            let q = sibling(length, id.block + 1, rise - id.rise, wrap_row(id.row + id.rise));
            let m = parent(2 * length, id.block / 2, rise, id.row);
            out.near += w * m.near;
            out.far += w * (cone * q.light + through(turn_back(q.T), m.far));
            if (OUTSIDE) {
                out.outside_near += w * m.outside_near;
                out.outside_far += w * (weights(2 * length, rise, 1) * q.S + q.T.x * m.outside_far);
            }
        } else {
            let start = wrap_row(id.row - (rise - id.rise));
            let p = sibling(length, id.block - 1, rise - id.rise, start);
            let m = parent(2 * length, id.block / 2, rise, start);
            out.near += w * (cone * p.light + through(p.T, m.near));
            out.far += w * m.far;
            if (OUTSIDE) {
                out.outside_near += w * (weights(2 * length, rise, 0) * p.S + p.T.x * m.outside_near);
                out.outside_far += w * m.outside_far;
            }
        }
    }
    write_arriving(index, out);
}

// ---------------------------------------------------------------------------
// gather: what the one-pixel rays through a pixel bring it
// ---------------------------------------------------------------------------

@compute @workgroup_size(256)
fn gather(@builtin(global_invocation_id) gid: vec3u) {
    let index = i32(gid.x);
    if (index >= params.work.x) { return; }
    let col = index / rows();
    let row = index % rows();

    var light = vec3f(0.0);
    var own = 0.0;
    var beyond = vec2f(0.0);
    // The same light as the needles of the fog show it.
    var shown = 0.0;
    var beyond_shown = vec2f(0.0);
    for (var rise = -1; rise <= 1; rise++) {
        let cone = cones[rise + 1] * ARRIVING_SCALE;
        let me = half_step(col, rise, row);

        // This pixel as the near half of a step...
        let m = read_arriving(slot(1, col, rise, row));
        let q = half_step(col, rise, wrap_row(row + rise));
        var arriving = m.near + cone * q.B + through(turn_back(q.T), m.far);
        // ...and as the far half of the one that arrives here.
        let start = wrap_row(row - rise);
        let n = read_arriving(slot(1, col, rise, start));
        let p = half_step(col, rise, start);
        arriving += n.far + cone * p.F + through(p.T, n.near);
        light += me.lit * arriving;

        let mine = 4.0 * cone * (me.length - me.lit) * me.share;
        own += mine;
        if (FOG) { shown += me.needles * (me.lit * arriving.x + mine * scene[grid_index(col, row)].x); }
        if (OUTSIDE) {
            let brought = me.lit * (m.outside_near + weights(1, rise, 1) * q.SB + q.T.x * m.outside_far
                + n.outside_far + weights(1, rise, 0) * p.SF + p.T.x * n.outside_near);
            beyond += brought;
            beyond_shown += me.needles * brought;
        }
    }
    let i = grid_index(col, row);
    let fluence = (light + own * scene[i].xyz) / ARRIVING_SCALE;
    // Each pass keeps its own half of the light, one after the other, so that either
    // can be left as it was: see `encode` in lightSolver.ts.
    let half = i + params.level.y * rows() * cols();
    result[half] = vec4f(fluence, shown / ARRIVING_SCALE);
    if (OUTSIDE) {
        outside_result[half] = vec4f(beyond, beyond_shown) / ARRIVING_SCALE;
    }
}
