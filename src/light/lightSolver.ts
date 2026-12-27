/**
 * The GPU side of the light solve: buffers, pipelines, and the order of passes.
 *
 * Reads `scene` and `vectors`, writes `result`; what fills the first two and
 * what looks at the last is `lightField.ts`'s business. The method is explained
 * in `shaders/lightSolve.wgsl` and the numbers come from `lightMath.ts`.
 *
 * ## Memory
 *
 * `up` keeps one end of every ray at every level, which is what `down` reads
 * back, and that is where the memory goes: 2 W H rays per level per axis, 12
 * bytes each. Everything else is a pair of buffers that levels take turns in.
 * The two passes (rays along x, then along y) reuse all of it.
 *
 * ## Every bind group is built once
 *
 * Nothing here depends on the camera, the particles or the frame, so `encode` is
 * a walk down a list. Only `setFrame` varies, and it picks which entries run.
 */

import { timestampWrites } from '../gpu/passTimer.ts';
import { type EdgeLights, outsideTable } from './edgeLights.ts';
import {
  type LightGrid,
  coneOffset,
  coneTable,
  rayCount,
  stepLengths,
} from './lightMath.ts';

const WORKGROUP = 256;
/** `kept_words()` and so on in the shader, in bytes: without static lights, and with. */
const RAY_BYTES = {
  plain: { kept: 12, other: 8, arriving: 12 },
  outside: { kept: 16, other: 12, arriving: 20 },
} as const;
const PARAMS_SIZE = 48;
const FRAME_SIZE = 48;

const ENTRY_POINTS = ['up', 'around', 'down', 'gather'] as const;
type EntryPoint = (typeof ENTRY_POINTS)[number];

/** The four kernels. */
export type SolverPipelines = Readonly<Record<EntryPoint, GPUComputePipeline>>;

export async function createSolverPipelines(
  device: GPUDevice,
  module: GPUShaderModule,
  /** Whether for solving with static lights: `OUTSIDE` in the shader. */
  outside: boolean,
  /** Whether trails are a fog: `FOG`. */
  fog: boolean,
): Promise<SolverPipelines> {
  const layouts = {
    up: layoutFor(device, 'up', [0, 1, 5, 6, 12], [7, 8], [2, 3]),
    around: layoutFor(device, 'around', [4, 5, 6], [10], [2, 3]),
    down: layoutFor(device, 'down', [0, 1, 4, 5, 9, 12], [10], [2, 3]),
    gather: layoutFor(device, 'gather', [0, 1, 4, 9, 12], [11, 13], [2, 3]),
  };
  const built = await Promise.all(
    ENTRY_POINTS.map((entryPoint) =>
      device.createComputePipelineAsync({
        label: `light-${entryPoint}`,
        layout: device.createPipelineLayout({ bindGroupLayouts: [layouts[entryPoint]] }),
        compute: { module, entryPoint, constants: { OUTSIDE: outside ? 1 : 0, FOG: fog ? 1 : 0 } },
      }),
    ),
  );
  const [up, around, down, gather] = built;
  return { up: up!, around: around!, down: down!, gather: gather! };
}

/** Explicit, because no one kernel uses every binding of `scene` and `params`. */
function layoutFor(
  device: GPUDevice,
  label: string,
  read: readonly number[],
  write: readonly number[],
  uniform: readonly number[],
): GPUBindGroupLayout {
  const entry = (binding: number, type: GPUBufferBindingType): GPUBindGroupLayoutEntry => ({
    binding,
    visibility: GPUShaderStage.COMPUTE,
    buffer: { type },
  });
  return device.createBindGroupLayout({
    label: `light-${label}`,
    entries: [
      ...read.map((b) => entry(b, 'read-only-storage')),
      ...write.map((b) => entry(b, 'storage')),
      ...uniform.map((b) => entry(b, 'uniform')),
    ],
  });
}

interface Step {
  readonly entryPoint: EntryPoint;
  /** Which way its rays run. */
  readonly axis: number;
  readonly group: GPUBindGroup;
  readonly workgroups: number;
  /** Only a Wrap world needs rays as long as itself. */
  readonly wrapOnly: boolean;
}

export class LightSolver {
  readonly grid: LightGrid;
  /** Per pixel: source colour as (Y, C), and extinction per world unit. */
  readonly scene: GPUBuffer;
  /** Per pixel: the trail field, in ordinary trails, then which way it shines. */
  readonly vectors: GPUBuffer;
  /** Per pixel: fluence, as (Y, C), then how brightly fog shows it. A half from each axis, to be added. */
  readonly result: GPUBuffer;
  /** Per pixel: fluence of the Bar and of the Sun, then as fog shows them. Halves likewise. */
  readonly outsideResult: GPUBuffer;

  private readonly device: GPUDevice;
  private readonly worldSize: readonly [number, number];
  private readonly buffers: GPUBuffer[] = [];
  /** Everything about rays, which `usePipelines` replaces. */
  private pipelines: SolverPipelines;
  private rayBuffers: GPUBuffer[] = [];
  /** What the static lights are, per axis; and which ones that is. */
  private outside: GPUBuffer[] | null = null;
  private lights = '';
  private readonly frameUniforms: GPUBuffer;
  private steps: Step[] = [];
  private wrap = false;
  /** Set when neither half of the light is worth keeping: see `encode`. */
  stale = true;
  private turn = 0;

  /** `worldSize` is the world's extent, which with `grid` fixes the pixel's shape. */
  constructor(
    device: GPUDevice,
    pipelines: SolverPipelines,
    grid: LightGrid,
    worldSize: readonly [number, number],
  ) {
    this.device = device;
    this.pipelines = pipelines;
    this.grid = grid;
    this.worldSize = worldSize;
    const { width, height } = grid;
    const pixels = width * height;

    const { STORAGE, UNIFORM, COPY_DST, COPY_SRC } = GPUBufferUsage;
    const make = (label: string, size: number, usage = STORAGE): GPUBuffer => {
      const buffer = device.createBuffer({ label: `light-${label}`, size, usage });
      this.buffers.push(buffer);
      return buffer;
    };
    this.scene = make('scene', pixels * 16, STORAGE | COPY_DST);
    this.vectors = make('vectors', pixels * 16, STORAGE | COPY_DST);
    this.result = make('result', pixels * 32, STORAGE | COPY_SRC);
    this.outsideResult = make('outside-result', pixels * 32);
    this.frameUniforms = make('frame', FRAME_SIZE, UNIFORM | COPY_DST);
    this.buildRays(false);
    this.setFrame(false, [0, 0, 0, 0, 0, 1, 1, 0]);
  }

  /**
   * Solve with these from now on, which are for `lights` or for none. Between one
   * and the other the rays are of another size, so their buffers are made anew.
   */
  usePipelines(pipelines: SolverPipelines, lights: EdgeLights | null): void {
    if (this.pipelines !== pipelines) {
      this.pipelines = pipelines;
      this.buildRays(lights !== null);
    }
    if (lights === null || this.outside === null) return;
    const wanted = JSON.stringify(lights);
    if (this.lights === wanted) return;
    this.lights = wanted;
    this.outside.forEach((buffer, axis) => {
      const table = outsideTable(lights, this.grid, this.worldSize, axis === 0 ? 0 : 1);
      this.device.queue.writeBuffer(buffer, 0, table);
    });
  }

  private buildRays(outside: boolean): void {
    const { device, pipelines, worldSize } = this;
    const { width, height } = this.grid;
    const bytes = outside ? RAY_BYTES.outside : RAY_BYTES.plain;
    this.stale = true;
    for (const buffer of this.rayBuffers) buffer.destroy();
    this.rayBuffers = [];
    this.steps = [];
    this.outside = outside ? [] : null;
    this.lights = '';
    const { STORAGE, UNIFORM, COPY_DST } = GPUBufferUsage;
    const make = (label: string, size: number, usage = STORAGE): GPUBuffer => {
      const buffer = device.createBuffer({ label: `light-${label}`, size, usage });
      this.rayBuffers.push(buffer);
      return buffer;
    };
    const unused = make('unused', 16);

    // The two axes, longest storage first: both share one set of buffers.
    const pixel = [worldSize[0] / width, worldSize[1] / height] as const;
    const axes = [
      { cols: width, rows: height, step: pixel[0], across: pixel[1] },
      { cols: height, rows: width, step: pixel[1], across: pixel[0] },
    ] as const;
    const largest = (length: number): number =>
      Math.max(...axes.map((a) => (length <= a.cols ? rayCount(a.cols, a.rows, length) : 0)));

    const kept = new Map<number, GPUBuffer>();
    for (let length = 2; length <= Math.max(width, height); length *= 2) {
      kept.set(length, make(`kept-${length}`, largest(length) * bytes.kept));
    }
    const most = largest(1);
    const other = [0, 1].map((i) => make(`other-${i}`, most * bytes.other));
    const arriving = [0, 1].map((i) => make(`arriving-${i}`, most * bytes.arriving));
    /** Neighbouring levels never share a buffer. */
    const turn = (pair: readonly GPUBuffer[], length: number): GPUBuffer =>
      pair[Math.log2(length) % 2]!;

    axes.forEach(({ cols, rows, step, across }, axis) => {
      const q = across / step;
      const table = coneTable(cols, q);
      const cones = make(`cones-${axis}`, table.byteLength, STORAGE | COPY_DST);
      device.queue.writeBuffer(cones, 0, table);
      const [flat, steep] = stepLengths(q);
      let edge = unused;
      if (this.outside !== null) {
        const size = 4 * (2 * table.length + 2 * cols + 2 * (rows + 1));
        edge = make(`outside-${axis}`, size, STORAGE | COPY_DST);
        this.outside.push(edge);
      }

      const add = (
        entryPoint: EntryPoint,
        length: number,
        count: number,
        bindings: Readonly<Record<number, GPUBuffer>>,
        parent = length,
        wrapOnly = false,
      ): void => {
        const params = make(`params`, PARAMS_SIZE, UNIFORM | COPY_DST);
        const data = new ArrayBuffer(PARAMS_SIZE);
        const longest = 2 * length === cols ? 1 : 0;
        new Int32Array(data).set([length, axis, cols, rows, count, longest, coneOffset(parent), table.length]);
        // HALF a step each: a ray crossing a column is half in the pixel it enters
        // by and half in the one it leaves by.
        new Float32Array(data).set([0.5 * flat, 0.5 * steep, step, across], 8);
        device.queue.writeBuffer(params, 0, data);
        this.steps.push({
          entryPoint,
          axis,
          wrapOnly,
          workgroups: Math.ceil(count / WORKGROUP),
          group: device.createBindGroup({
            label: `light-${entryPoint}-${length}`,
            layout: pipelines[entryPoint].getBindGroupLayout(0),
            entries: Object.entries({ ...bindings, 2: params, 3: this.frameUniforms }).map(
              ([binding, buffer]) => ({ binding: Number(binding), resource: { buffer } }),
            ),
          }),
        });
      };

      const scene = { 0: this.scene, 1: this.vectors, 12: edge };
      for (let length = 2; length <= cols; length *= 2) {
        const below = length === 2 ? null : length / 2;
        add('up', length, rayCount(cols, rows, length), {
          ...scene,
          5: below === null ? unused : kept.get(below)!,
          6: below === null ? unused : turn(other, below),
          7: kept.get(length)!,
          8: turn(other, length),
        }, length, length === cols);
      }
      add('around', cols, rayCount(cols, rows, cols), {
        4: cones,
        5: kept.get(cols)!,
        6: turn(other, cols),
        10: turn(arriving, cols),
      }, cols, true);
      for (let length = cols / 2; length >= 1; length /= 2) {
        add('down', length, rayCount(cols, rows, length), {
          ...scene,
          4: cones,
          5: length === 1 ? unused : kept.get(length)!,
          9: turn(arriving, 2 * length),
          10: turn(arriving, length),
        }, 2 * length);
      }
      add('gather', 1, cols * rows, {
        ...scene,
        4: cones,
        9: turn(arriving, 1),
        11: this.result,
        13: this.outsideResult,
      });
    });

  }

  /**
   * Whether light leaving one edge comes back at the other, and `trailUniforms`.
   * Before the encoder opens.
   */
  setFrame(wrap: boolean, trail: readonly number[]): void {
    if (wrap !== this.wrap) this.stale = true;
    this.wrap = wrap;
    const data = new ArrayBuffer(FRAME_SIZE);
    new Int32Array(data)[0] = wrap ? 1 : 0;
    new Float32Array(data).set(trail, 4);
    this.device.queue.writeBuffer(this.frameUniforms, 0, data);
  }

  /**
   * Solve. The rays along x and those along y have nothing to do with each other
   * but that their light is added up at the end, so with `alternate` only one kind
   * is solved, in turns, and the other's half is a frame old. Both are when there is
   * no such half: the rays were made anew, or `stale` says the last is about
   * something else.
   */
  encode(encoder: GPUCommandEncoder, alternate = false): void {
    const only = alternate && !this.stale ? this.turn : null;
    this.stale = false;
    this.turn = 1 - this.turn;

    const pass = encoder.beginComputePass({
      label: 'light-solve',
      timestampWrites: timestampWrites('light-solve'),
    });
    for (const step of this.steps) {
      if (only !== null && step.axis !== only) continue;
      if (step.wrapOnly && !this.wrap) continue;
      pass.setPipeline(this.pipelines[step.entryPoint]);
      pass.setBindGroup(0, step.group);
      pass.dispatchWorkgroups(step.workgroups);
    }
    pass.end();
  }

  destroy(): void {
    for (const buffer of [...this.buffers, ...this.rayBuffers]) buffer.destroy();
  }
}
