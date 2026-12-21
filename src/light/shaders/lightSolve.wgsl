// ============================================================================
// lightSolve.wgsl -- every pixel's light from every other, exactly once each.
//
// Reciprocal holographic radiance cascades: the method is Orion Reed's
// (github.com/OrionReed/radiance), this implementation is ours. It differs in
// what it carries (hue as an angle that the trail field turns, and the light
// passing THROUGH each pixel) and in its world (any aspect, and a torus).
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
// and two derivatives are worth having:
//
//     dE/d(light)          what ARRIVES at a pixel      -> the fluence
//     dE/d(transmittance)  what PASSES THROUGH a pixel  -> Crossfire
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
// HOST SIDE: lightSolver.ts (buffers, dispatch order), lightMath.ts (weights).
// ============================================================================

struct Params {
    // x: length   y: pass (0 travels +x, 1 travels +y)   z: cols   w: rows
    level : vec4i,
    // x: rays (or pixels) to compute   y: this is the longest level
    // z: where the PARENT level's weights start in `cones`   w: reserved
    work  : vec4i,
    // xy: half-step lengths, flat and steep, in columns   zw: a pixel's size in
    // world units, along the columns and across them
    shape : vec4f,
}
struct Frame {
    world : vec4i,   // x: 1 when the world wraps   yzw: reserved
    // x: how strongly a thread prefers two lights of the same hue, or if negative
    // of opposite ones. With particles' saturation 1.5 takes the other kind to
    // about zero.   yzw: reserved
    cross : vec4f,
}

@group(0) @binding(0) var<storage, read> scene : array<vec4f>;      // Y, C, extinction per world unit
@group(0) @binding(1) var<storage, read> vectors : array<vec4f>;    // xy: radians per pixel step in x and in y   zw: `facing`
@group(0) @binding(2) var<uniform> params : Params;
@group(0) @binding(3) var<uniform> frame : Frame;
@group(0) @binding(4) var<storage, read> cones : array<f32>;
@group(0) @binding(5) var<storage, read> kept_in : array<u32>;
@group(0) @binding(6) var<storage, read> other_in : array<vec2u>;
@group(0) @binding(7) var<storage, read_write> kept_out : array<u32>;
@group(0) @binding(8) var<storage, read_write> other_out : array<vec2u>;
@group(0) @binding(9) var<storage, read> arriving_in : array<u32>;
@group(0) @binding(10) var<storage, read_write> arriving_out : array<u32>;
@group(0) @binding(11) var<storage, read_write> result : array<vec4f>;  // two per pixel: fluence, crossfire

// Whether the light passing through is tracked. Off, `down` carries 3 words per
// ray instead of 7, so a Crossfire of zero costs nothing.
override CROSSFIRE : bool = true;

// How many times round a Wrap world light is followed. The haze has all but
// extinguished it by then; a hard stop would show as a step at the world's seam.
const LAPS : i32 = 4;

// Arriving light rides this far above its real value. Crossfire is a product of
// two dim numbers times a small angle, which fp16 would otherwise flush.
const ARRIVING_SCALE : f32 = 64.0;

const KEPT_WORDS : i32 = 3;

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

struct Ray { F : vec3f, B : vec3f, T : vec3f, }
fn join(p: Ray, q: Ray) -> Ray {
    return Ray(q.F + through(q.T, p.F),
               p.B + through(turn_back(p.T), q.B),
               vec3f(p.T.x * q.T.x, cmul(p.T.yz, q.T.yz)));
}

// Every pair of lights whose sightline passes through a segment, summed. L is
// the light arriving at its near end, R at its far end. Seven numbers because a
// thread's colour is bilinear in the two and each half of it turns differently:
//   a = Y_L Y_R    r = Y_L C_R    l = Y_R C_L    k = conj(C_L) C_R
struct Pairs { a : f32, r : vec2f, l : vec2f, k : vec2f, }
fn no_pairs() -> Pairs { return Pairs(0.0, vec2f(0.0), vec2f(0.0), vec2f(0.0)); }
fn pair(L: vec3f, R: vec3f) -> Pairs {
    return Pairs(L.x * R.x, L.x * R.yz, R.x * L.yz, cmul(conj(L.yz), R.yz));
}
/// The far end retreats past `T`: R has further to come.
fn shorten_far(p: Pairs, T: vec3f) -> Pairs {
    let u = conj(T.yz);
    return Pairs(p.a * T.x, cmul(u, p.r), p.l * T.x, cmul(u, p.k));
}
/// The near end advances past `T`: L has further to come.
fn shorten_near(p: Pairs, T: vec3f) -> Pairs {
    return Pairs(p.a * T.x, p.r * T.x, cmul(T.yz, p.l), cmul(conj(T.yz), p.k));
}
fn add_pairs(a: Pairs, b: Pairs, w: f32) -> Pairs {
    return Pairs(a.a + w * b.a, a.r + w * b.r, a.l + w * b.l, a.k + w * b.k);
}

// ---------------------------------------------------------------------------
// Storage. fp16 throughout.
// ---------------------------------------------------------------------------

struct Kept { light : vec3f, T : vec3f, }
fn read_kept(index: i32) -> Kept {
    let i = index * KEPT_WORDS;
    let m = unpack2x16float(kept_in[i + 1]);
    return Kept(vec3f(unpack2x16float(kept_in[i]), m.x), vec3f(m.y, unpack2x16float(kept_in[i + 2])));
}
fn read_other(index: i32) -> vec3f {
    let o = other_in[index];
    return vec3f(unpack2x16float(o.x), unpack2x16float(o.y).x);
}

struct Arriving { near : vec3f, far : vec3f, pairs : Pairs, }
fn arriving_words() -> i32 { return select(3, 7, CROSSFIRE); }
fn read_arriving(index: i32) -> Arriving {
    let i = index * arriving_words();
    let b = unpack2x16float(arriving_in[i + 1]);
    var pairs = no_pairs();
    if (CROSSFIRE) {
        let e = unpack2x16float(arriving_in[i + 6]);
        pairs = Pairs(e.x, unpack2x16float(arriving_in[i + 3]),
                      unpack2x16float(arriving_in[i + 4]), unpack2x16float(arriving_in[i + 5]));
    }
    return Arriving(vec3f(unpack2x16float(arriving_in[i]), b.x),
                    vec3f(b.y, unpack2x16float(arriving_in[i + 2])), pairs);
}
fn write_arriving(index: i32, v: Arriving) {
    let i = index * arriving_words();
    arriving_out[i] = pack2x16float(v.near.xy);
    arriving_out[i + 1] = pack2x16float(vec2f(v.near.z, v.far.x));
    arriving_out[i + 2] = pack2x16float(v.far.yz);
    if (CROSSFIRE) {
        arriving_out[i + 3] = pack2x16float(v.pairs.r);
        arriving_out[i + 4] = pack2x16float(v.pairs.l);
        arriving_out[i + 5] = pack2x16float(v.pairs.k);
        arriving_out[i + 6] = pack2x16float(vec2f(v.pairs.a, 0.0));
    }
}

// ---------------------------------------------------------------------------
// The shortest rays cross ONE column, from its left edge to its right: half the
// way in the pixel they enter by, half in the one they leave by
// ---------------------------------------------------------------------------

struct Half {
    F      : vec3f,   // light leaving its far end, and its near one
    B      : vec3f,
    T      : vec3f,
    length : f32,
    lit    : f32,     // the length again, each part weighed by how dim arriving light is by then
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
    if (row >= rows()) { return Half(vec3f(0.0), vec3f(0.0), vec3f(0.0), 0.0, 0.0); }
    let i = grid_index(col, row);
    let s = scene[i];
    let steep = abs(rise);
    let length = select(params.shape.x, params.shape.y, steep == 1);
    let depth = max(s.w * length * params.shape.z, 1e-6);
    let t = exp(-depth);
    // (1 - t) / depth, by series where the subtraction would lose it.
    var mean = (1.0 - t) / depth;
    if (depth < 0.05) { mean = 1.0 - depth * (0.5 - depth * (1.0 / 6.0 - depth / 24.0)); }
    // A LINE INTEGRAL OF A VECTOR FIELD DOES NOT CARE THAT THE PATH IS A
    // STAIRCASE: v.dx + v.dy adds up exactly along it, so no length enters here.
    let v = select(vectors[i].yxwz, vectors[i], params.level.y == 0);
    let per_step = v.xy;
    let angle = 0.5 * (per_step.x + f32(rise) * per_step.y);
    let light = s.xyz * (depth * mean);
    let ahead = normalize(vec2f(1.0, f32(rise)) * params.shape.zw);
    return Half(light * beam(v.zw, ahead), light * beam(v.zw, -ahead), t * vec3f(1.0, cos(angle), sin(angle)), length, length * mean);
}

fn grid_index(col: i32, row: i32) -> i32 {
    // Texture order: grid row (y) times grid width, plus grid column (x).
    return select(col * rows() + row, row * cols() + col, params.level.y == 0);
}

fn step_ray(col: i32, rise: i32, row: i32) -> Ray {
    let p = half_step(col, rise, row);
    let q = half_step(col, rise, wrap_row(row + rise));
    return join(Ray(p.F, p.B, p.T), Ray(q.F, q.B, q.T));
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
    if ((block & 1) == 0) { return Ray(k.light, o, k.T); }
    return Ray(o, k.light, k.T);
}

@compute @workgroup_size(256)
fn up(@builtin(global_invocation_id) gid: vec3u) {
    let index = i32(gid.x);
    if (index >= params.work.x) { return; }
    let length = params.level.x;
    let id = ray_id(index, length);
    if (id.row >= wrap_rows()) { return; }

    var sum = Ray(vec3f(0.0), vec3f(0.0), vec3f(0.0));
    for (var bend = -1; bend <= 1; bend++) {
        let w = join_weight(length, id.rise, bend);
        if (w == 0.0) { continue; }
        let a = (id.rise - bend) / 2;
        let r = join(child(length / 2, 2 * id.block, a, id.row),
                     child(length / 2, 2 * id.block + 1, id.rise - a, wrap_row(id.row + a)));
        sum = Ray(sum.F + w * r.F, sum.B + w * r.B, sum.T + w * r.T);
    }
    let first = (id.block & 1) == 0;
    let kept = select(sum.B, sum.F, first);
    let other = select(sum.F, sum.B, first);
    let i = index * KEPT_WORDS;
    kept_out[i] = pack2x16float(kept.xy);
    kept_out[i + 1] = pack2x16float(vec2f(kept.z, sum.T.x));
    kept_out[i + 2] = pack2x16float(sum.T.yz);
    other_out[index] = vec2u(pack2x16float(other.xy), pack2x16float(vec2f(other.z, 0.0)));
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
        far = read_other(ahead) + through(turn_back(read_kept(ahead).T), far);
    }
    let w = cones[params.work.z + id.rise + length] * ARRIVING_SCALE;
    write_arriving(index, Arriving(w * near, w * far, add_pairs(no_pairs(), pair(near, far), w)));
}

// ---------------------------------------------------------------------------
// down: `up` in reverse. `near` is the light arriving at a segment's near end,
// `far` at its far end, both already weighted by the angle they come from.
// ---------------------------------------------------------------------------

fn sibling(length: i32, block: i32, rise: i32, row: i32) -> Kept {
    if (length == 1) {
        let r = step_ray(block, rise, row);
        return Kept(select(r.B, r.F, (block & 1) == 0), r.T);
    }
    return read_kept(slot(length, block, rise, row));
}

fn parent(length: i32, block: i32, rise: i32, row: i32) -> Arriving {
    if (params.work.y == 1 && !wraps()) { return Arriving(vec3f(0.0), vec3f(0.0), no_pairs()); }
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
    var out = Arriving(vec3f(0.0), vec3f(0.0), no_pairs());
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
            if (CROSSFIRE) {
                out.pairs = add_pairs(out.pairs, pair(m.near, q.light), w);
                out.pairs = add_pairs(out.pairs, shorten_far(m.pairs, q.T), w);
            }
        } else {
            let start = wrap_row(id.row - (rise - id.rise));
            let p = sibling(length, id.block - 1, rise - id.rise, start);
            let m = parent(2 * length, id.block / 2, rise, start);
            out.near += w * (cone * p.light + through(p.T, m.near));
            out.far += w * m.far;
            if (CROSSFIRE) {
                out.pairs = add_pairs(out.pairs, pair(p.light, m.far), w);
                out.pairs = add_pairs(out.pairs, shorten_near(m.pairs, p.T), w);
            }
        }
    }
    write_arriving(index, out);
}

// ---------------------------------------------------------------------------
// gather: what the one-pixel rays through a pixel bring it
// ---------------------------------------------------------------------------

fn thread(p: Pairs) -> vec3f { return vec3f(max(0.0, p.a + frame.cross.x * p.k.x), p.r + p.l); }

@compute @workgroup_size(256)
fn gather(@builtin(global_invocation_id) gid: vec3u) {
    let index = i32(gid.x);
    if (index >= params.work.x) { return; }
    let col = index / rows();
    let row = index % rows();

    var light = vec3f(0.0);
    var own = 0.0;
    var threads = vec3f(0.0);
    for (var rise = -1; rise <= 1; rise++) {
        let cone = cones[rise + 1] * ARRIVING_SCALE;
        let me = half_step(col, rise, row);

        // This pixel as the near half of a step...
        let m = read_arriving(slot(1, col, rise, row));
        let q = half_step(col, rise, wrap_row(row + rise));
        light += me.lit * (m.near + cone * q.B + through(turn_back(q.T), m.far));
        // ...and as the far half of the one that arrives here.
        let start = wrap_row(row - rise);
        let n = read_arriving(slot(1, col, rise, start));
        let p = half_step(col, rise, start);
        light += me.lit * (n.far + cone * p.F + through(p.T, n.near));

        own += 4.0 * cone * (me.length - me.lit);
        if (CROSSFIRE) {
            let near = add_pairs(pair(m.near, q.B), shorten_far(m.pairs, q.T), 1.0);
            let far = add_pairs(pair(p.F, n.far), shorten_near(n.pairs, p.T), 1.0);
            // Two lights that cross here have crossed ALL of this pixel between
            // them, wherever in it they are measured: hence length, not `lit`.
            threads += me.length * (thread(shorten_far(near, me.T)) + thread(shorten_near(far, me.T)));
        }
    }
    let i = grid_index(col, row);
    let fluence = (light + own * scene[i].xyz) / ARRIVING_SCALE;
    var before = array<vec3f, 2>(vec3f(0.0), vec3f(0.0));
    if (params.level.y == 1) { before = array<vec3f, 2>(result[2 * i].xyz, result[2 * i + 1].xyz); }
    result[2 * i] = vec4f(before[0] + fluence, 0.0);
    result[2 * i + 1] = vec4f(before[1] + threads / ARRIVING_SCALE, 0.0);
}
