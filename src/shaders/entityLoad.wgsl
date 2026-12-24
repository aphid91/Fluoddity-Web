// ============================================================================
// entityLoad.wgsl -- reading a particle out of the entity buffer.
//
// THE BUFFER IS SPLIT, NOT AN array<Entity>. All the `pos_vel` come first, then
// all the `misc`:
//
//     [ pos_vel 0 .. pos_vel N-1 | misc 0 .. misc N-1 ]
//
// Same bytes and the same size as N 32-byte Entities, in a different order. The
// physics runs many times per frame and mostly needs the first half only, so
// this halves what each sub-step pulls through the GPU's cache -- see
// `load_for_step` in entityUpdate.wgsl. The host's half of this fact is
// `entityConfigLane` in layout.ts.
//
// STAMPS ARE NOT SPLIT. A stamp is a packed array<Entity>, on the GPU and in a
// saved world: its length varies, and its format is a file format.
//
// INCLUDE THIS *AFTER* DECLARING THE BINDING, which must be named `entities`:
//
//     @group(0) @binding(0) var<storage, read> entities : array<vec4f>;
//     #include "entityLoad.wgsl"
//
// The reason is freeListOps.wgsl's: a function that names a binding must follow
// it. A shader that also WRITES particles includes entityStore.wgsl instead.
// ============================================================================

// How many particles the buffer holds. The host sizes it to exactly
// `entityCount` of them, so this is the count every cohort division uses.
fn entity_capacity() -> u32 { return arrayLength(&entities) / 2u; }

fn load_entity(index: u32) -> Entity {
    return Entity(entities[index], entities[entity_capacity() + index]);
}
