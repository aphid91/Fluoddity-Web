// ============================================================================
// entityStore.wgsl -- writing a particle, for shaders that bind `entities`
// read_write. Brings entityLoad.wgsl with it; see there for the buffer's layout
// and for why this must be included after the binding.
//
// Separate from the load because a function that writes `entities` does not
// compile in a shader that binds it read-only.
// ============================================================================

#include "entityLoad.wgsl"

fn store_entity(index: u32, e: Entity) {
    entities[index] = e.pos_vel;
    entities[entity_capacity() + index] = e.misc;
}
