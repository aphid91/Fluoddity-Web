// How much fog a trail makes: for the solve, and for showing it.

/// Extinction per world unit of fog of density 1.
const FOG_EXTINCTION : f32 = 3.0;

/// The density of the fog where the trail is this strong, in ordinary trails.
///
/// `fog` is x: density in an ordinary trail   y: response, the power of a trail's
/// strength that it goes by   z: the density it levels off at. The last is not in
/// proportion to the first, so that thickening the fog widens its halos and leaves
/// what was already thick as it was.
fn fog_density(trail: vec2f, fog: vec3f) -> f32 {
    let density = fog.x * pow(length(trail), fog.y);
    return density / (1.0 + density / max(fog.z, 1e-3));
}
