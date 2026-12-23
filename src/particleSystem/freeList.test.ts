import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEAD_CONFIG,
  FREE_LIST_HEADER_BYTES,
  FREE_LIST_SLOT_BYTES,
  deadEntityBytes,
  freeListAfterMigration,
  freeListSize,
  initialFreeList,
  spawnCountFor,
} from './freeList.ts';
import { ENTITY, ENTITY_STRIDE } from './layout.ts';

test('freeListSize is a header plus one u32 per entity', () => {
  assert.equal(freeListSize(10), FREE_LIST_HEADER_BYTES + 10 * FREE_LIST_SLOT_BYTES);
});

// THE REGRESSION GUARD for the studio black screen.
//
// `FreeList` ends in a runtime-sized `array<u32>`, so WebGPU's minimum binding
// size is the header PLUS ONE ELEMENT -- 8 bytes, not 4. The dummy was sized at
// 4, which is non-zero and allocates fine, then fails at dispatch:
//
//     Buffer "FreeList (dummy)" bound with size 4 ... is too small. The
//     pipeline requires a buffer binding which is at least 8 bytes.
//
// That rejects every submit() for the frame, so the studio's canvas froze on its
// last good frame while the UI kept working -- a black screen on load, caused by
// a buffer the studio never reads.
//
// This test previously asserted only `freeListSize(0) > 0`, which is exactly the
// weaker property that let 4 through. Assert the real minimum instead.
test('the studio dummy meets the minimum binding size for a runtime array', () => {
  const MIN_BINDING_BYTES = FREE_LIST_HEADER_BYTES + FREE_LIST_SLOT_BYTES;
  assert.equal(MIN_BINDING_BYTES, 8);
  assert.ok(
    freeListSize(0) >= MIN_BINDING_BYTES,
    'a header-only dummy fails validation and freezes every frame',
  );
});

test('initialFreeList marks every index available exactly once', () => {
  const list = initialFreeList(5);
  assert.equal(list[0], 5, 'head is the count of available slots');
  assert.deepEqual([...list.slice(1)].sort((a, b) => a - b), [0, 1, 2, 3, 4]);
});

test('an empty pool has a zero head', () => {
  assert.deepEqual([...initialFreeList(0)], [0]);
});

// ---------------------------------------------------------------------------
// The lane offsets `deadEntityBytes` writes are the ones `common.wgsl` reads.
// Hardcoding them would be a silent corruption if Entity ever moved: the buffer
// would be written to the wrong lane and every particle would read as alive.
// ---------------------------------------------------------------------------

test('deadEntityBytes writes config_index where the layout says it is', () => {
  // The buffer is split: 3 pos_vel (lanes 0-11), then 3 misc (12-23), and
  // config_index is misc.y. Spelled out here rather than computed with the same
  // helper the code uses, which would agree with itself however wrong it was.
  assert.equal(ENTITY.members.find((m) => m.name === 'misc')?.size, 16);
  const bytes = deadEntityBytes(3);
  assert.equal(bytes.byteLength, 3 * ENTITY_STRIDE);
  const ints = new Int32Array(bytes);
  for (const lane of [13, 17, 21]) assert.equal(ints[lane], DEAD_CONFIG);
});

test('deadEntityBytes zeroes every lane except config_index', () => {
  // The trap this guards: a naively zeroed buffer is a buffer of LIVE particles
  // on config 0, not an empty world.
  const ints = [...new Int32Array(deadEntityBytes(2))];
  assert.equal(ints.filter((v) => v === DEAD_CONFIG).length, 2);
  assert.equal(ints.filter((v) => v === 0).length, 2 * 8 - 2);
  // Zeroed positions are also how the physics spots a particle that MIGHT be
  // dead without reading misc (`load_for_step`).
  assert.deepEqual(ints.slice(0, 8), [0, 0, 0, 0, 0, 0, 0, 0]);
});

test('a dead config index is negative', () => {
  // The whole convention: `e_is_dead` tests `< 0`, so any negative value works
  // and zero must never be used.
  assert.ok(DEAD_CONFIG < 0);
});

// ---------------------------------------------------------------------------
// spawnCountFor
// ---------------------------------------------------------------------------

test('spawn count is proportional to AREA, not radius', () => {
  // The rate cancels pi so both counts are exact integers. Rounding happens per
  // call, so comparing two independently-rounded counts would fail on the
  // rounding rather than on the relationship (52.36 -> 52 but 209.44 -> 209,
  // and 52*4 is 208).
  const rate = 100 / Math.PI;
  const small = spawnCountFor(1, rate, 1, Infinity); // area*rate = 100
  const big = spawnCountFor(2, rate, 1, Infinity); //  area*rate = 400
  assert.equal(small, 100);
  assert.equal(big, 400);
  // Twice the radius covers four times the canvas, so it deposits four times
  // the material -- requirement 5, and what makes a big brush feel like a wide
  // nozzle rather than a thin one dragged faster.
  assert.equal(big, small * 4);
});

test('spawn count is clamped to what the pool can supply', () => {
  assert.equal(spawnCountFor(100, 10_000, 1, 7), 7);
});

test('spawn count is zero for degenerate inputs', () => {
  assert.equal(spawnCountFor(0, 1000, 1, 100), 0);
  assert.equal(spawnCountFor(5, 0, 1, 100), 0);
  assert.equal(spawnCountFor(5, 1000, 0, 100), 0);
  assert.equal(spawnCountFor(5, 1000, 1, 0), 0);
});

test('spawn count scales with dt, so a drag is frame-rate independent', () => {
  // The rate is chosen so `area * rate` is exactly 1800, making the counts whole
  // numbers at both frame rates. The count is ROUNDED, so a rate landing near a
  // half would make this assert a rounding artifact rather than the
  // proportionality it exists to pin.
  const radius = 3;
  const rate = 1800 / (Math.PI * radius * radius);
  const at30 = spawnCountFor(radius, rate, 1 / 30, Infinity);
  const at60 = spawnCountFor(radius, rate, 1 / 60, Infinity);
  assert.equal(at30, 60);
  assert.equal(at60, 30);
  assert.equal(at30, at60 * 2);
});

// ---------------------------------------------------------------------------
// Migration -- rebuilding the pool after a Max Particles change
// ---------------------------------------------------------------------------

test('after migration the head is the number of free slots', () => {
  const list = freeListAfterMigration(10, 4);
  assert.equal(list[0], 6, '10 slots, 4 live');
});

test('the migrated pool holds exactly the slots past the live block', () => {
  const list = freeListAfterMigration(10, 4);
  const slots = [...list.slice(1, 1 + 6)].sort((a, b) => a - b);
  assert.deepEqual(slots, [4, 5, 6, 7, 8, 9]);
});

test('the lowest free index is on top, so allocation runs upward', () => {
  const list = freeListAfterMigration(10, 4);
  const head = list[0]!;
  // The stack pops slots[head-1]; that should be the first slot after the live
  // block, so a migrated world fills contiguously rather than scattering.
  assert.equal(list[head], 4);
});

test('a full buffer after migration has an empty pool', () => {
  const list = freeListAfterMigration(5, 5);
  assert.equal(list[0], 0);
});

test('migration clamps a live count past the buffer', () => {
  // Truncation is silent and specified: more live particles than slots means
  // the excess is dropped, and the pool is simply empty.
  const list = freeListAfterMigration(5, 99);
  assert.equal(list[0], 0);
});

// ---------------------------------------------------------------------------
// Allocation order -- what makes a high-water mark possible
//
// The stack pops slots[head-1]. Filling DESCENDING means index 0 pops first, so
// allocation runs upward from the bottom of the buffer and every live particle
// sits below the mark. Filling ascending (which this once did) handed out the
// highest index first, putting live particles at the END -- so any bound
// computed from the mark was the whole buffer from the first particle painted.
// ---------------------------------------------------------------------------

test('the first particle created takes index 0', () => {
  const list = initialFreeList(5);
  const head = list[0]!;
  assert.equal(list[head], 0, 'top of stack is the lowest index');
});

test('allocation runs upward through the buffer', () => {
  const list = initialFreeList(5);
  const head = list[0]!;
  // Popping in order: slots[head-1], slots[head-2], ...
  const order = [];
  for (let i = head; i >= 1; i--) order.push(list[i]);
  assert.deepEqual(order, [0, 1, 2, 3, 4]);
});

test('a migrated pool also allocates upward from the live block', () => {
  const list = freeListAfterMigration(10, 4);
  const head = list[0]!;
  const order = [];
  for (let i = head; i >= 1; i--) order.push(list[i]);
  assert.deepEqual(order, [4, 5, 6, 7, 8, 9]);
});
