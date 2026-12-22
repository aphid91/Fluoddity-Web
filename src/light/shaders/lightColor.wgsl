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
