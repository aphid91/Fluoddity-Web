// How much fog a trail makes: for the solve, and for showing it.

// Trails many times the average count for no more than this many. A few are
// hundreds of times it, and would be walls.
const THICKEST_FOG : f32 = 10.0;

/// How much fog a trail makes, an average one about 1.
fn fog_amount(trail: vec2f) -> f32 {
    let strength = length(trail);
    return strength / (1.0 + strength / THICKEST_FOG);
}
