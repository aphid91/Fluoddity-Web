/**
 * Light view: the particles as lamps, matter and shadow, lit by each other.
 *
 * Owned by the Camera, as the third way it can draw the world. Once per
 * displayed frame the particles are poured onto a grid over the world, the light
 * between every pair of its pixels is solved (`lightSolver.ts`), and the result
 * is kept as two textures; every motion-blur sample then draws lit air and lit
 * particles from those. docs/ARCHITECTURE.md, "Light view", has the whole story.
 *
 * ## Nothing exists until it is asked for
 *
 * The solver wants over 100 MB at its larger sizes and eight pipelines, and most
 * sessions never open this view. So the first `prepare` starts compiling and
 * reports "not yet"; the Camera draws particles until it reports otherwise.
 *
 * ## One solve per displayed frame, not per sample
 *
 * Motion blur renders several moments and averages them. The light moves too
 * little between those moments to be worth solving for each; the sprites, drawn
 * per sample, are what the eye follows.
 */

import { HDR_FORMAT } from '../app/renderTargets.ts';
import { timestampWrites } from '../gpu/passTimer.ts';
import { compileModule } from '../gpu/shaderModule.ts';
import { worldHalfExtent } from '../particleSystem/coords.ts';
import type { CameraFrame } from '../camera/camera.ts';
import { type LightGrid, autoResolution, gridFor, resolutionFor } from './lightMath.ts';
import { LightSolver, type SolverPipelines, createSolverPipelines } from './lightSolver.ts';
import { LIGHT_UNIFORM_SIZE, type LightSettings, packLightUniforms } from './lightUniforms.ts';

import gridSource from './shaders/lightGrid.wgsl';
import solveSource from './shaders/lightSolve.wgsl';
import viewSource from './shaders/lightView.wgsl';

/** What Light view needs from a frame beyond what every camera mode does. */
export interface LightFrame {
  readonly settings: LightSettings;
  /** Whether the world wraps, and so whether light does. */
  readonly wraps: boolean;
  /** The painted field, whose walls block light. */
  readonly field: GPUTextureView;
}

interface Pipelines {
  readonly solver: SolverPipelines;
  readonly splat: GPUComputePipeline;
  readonly measure: GPUComputePipeline;
  readonly resolve: GPUComputePipeline;
  readonly finish: GPUComputePipeline;
  readonly air: GPURenderPipeline;
  readonly sprites: GPURenderPipeline;
}

/** Everything whose size follows the light grid. Replaced whole. */
interface Sized {
  readonly key: string;
  readonly solver: LightSolver;
  readonly deposits: GPUBuffer;
  readonly textures: readonly [GPUTexture, GPUTexture];
  readonly finish: GPUBindGroup;
  readonly air: GPUBindGroup;
  readonly views: readonly [GPUTextureView, GPUTextureView];
  /**
   * Per canvas view, of which there are two: see `Camera.canvasGroups`. Emptied
   * when the painted field is replaced, which is what `field` is here to notice.
   */
  resolve: WeakMap<GPUTextureView, GPUBindGroup>;
  field: GPUTextureView | null;
}

/** The groups that name the entity buffer, which a world rebuild replaces. */
interface Bound {
  readonly entities: GPUBuffer;
  readonly sized: Sized;
  readonly splat: GPUBindGroup;
  readonly sprites: GPUBindGroup;
}

/** `STATS_WORDS` in lightCommon.wgsl, in bytes. */
const STATS_SIZE = 69 * 4;
/** Grid the machine is timed at before Auto picks one. */
const PROBE_RESOLUTION = 256;
/** `@workgroup_size(256)` in lightGrid.wgsl's `splat`. */
const SPLAT_WORKGROUP = 256;
/** `@workgroup_size(8, 8)` in its two per-pixel kernels. */
const PIXEL_WORKGROUP = 8;

export class LightView {
  private readonly device: GPUDevice;
  private readonly uniforms: GPUBuffer;
  private readonly stats: GPUBuffer;
  private readonly sampler: GPUSampler;

  private loading: Promise<void> | null = null;
  private pipelines: Pipelines | null = null;
  /** What Auto means here: a guess until the probe reports. */
  private autoResolution = PROBE_RESOLUTION;

  private sized: Sized | null = null;
  private bound: Bound | null = null;
  private solved = false;
  private destroyed = false;

  constructor(device: GPUDevice) {
    this.device = device;
    this.uniforms = device.createBuffer({
      label: 'LightUniforms',
      size: LIGHT_UNIFORM_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.stats = device.createBuffer({
      label: 'light-stats',
      size: STATS_SIZE,
      usage: GPUBufferUsage.STORAGE,
    });
    this.sampler = device.createSampler({
      label: 'light',
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
  }

  /**
   * Get ready to draw this frame, before its encoder opens. False when it cannot
   * -- still compiling, or a shader failed -- and the caller should draw
   * something else.
   */
  prepare(frame: CameraFrame, view: { pan: readonly [number, number]; zoom: number }): boolean {
    this.solved = false;
    const light = frame.light;
    if (light === undefined) return false;
    this.loading ??= this.load();
    if (this.pipelines === null) return false;

    const aspect = frame.canvasSize[0] / frame.canvasSize[1];
    const resolution = resolutionFor(light.settings.quality) ?? this.autoResolution;
    const sized = this.size(this.pipelines, gridFor(resolution, aspect), frame.canvasSize);
    this.bind(this.pipelines, sized, frame.entities);
    sized.solver.setWrap(light.wraps);

    this.device.queue.writeBuffer(
      this.uniforms,
      0,
      packLightUniforms({
        view: { ...view, canvasSize: frame.canvasSize, windowSize: frame.windowSize },
        grid: sized.solver.grid,
        entityCount: frame.entityCount,
        colorMode: frame.colorMode,
        highlightedCohort: frame.highlightedCohort ?? -1,
        swatches: frame.swatchColors ?? [],
        settings: light.settings,
      }),
    );
    return true;
  }

  /** Draw one sample. Only after a `prepare` that returned true. */
  render(encoder: GPUCommandEncoder, target: GPUTextureView, frame: CameraFrame): void {
    const { pipelines, bound } = this;
    if (pipelines === null || bound === null || frame.light === undefined) return;
    const { sized } = bound;

    if (!this.solved) {
      this.solve(encoder, pipelines, bound, frame, frame.light);
      this.solved = true;
    }

    const pass = encoder.beginRenderPass({
      label: 'camera-light',
      timestampWrites: timestampWrites('camera-light'),
      colorAttachments: [
        {
          view: target,
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(pipelines.air);
    pass.setBindGroup(0, sized.air);
    pass.draw(4);
    pass.setPipeline(pipelines.sprites);
    pass.setBindGroup(0, bound.sprites);
    pass.draw(4, frame.entityCount);
    pass.end();
  }

  private solve(
    encoder: GPUCommandEncoder,
    pipelines: Pipelines,
    bound: Bound,
    frame: CameraFrame,
    light: LightFrame,
  ): void {
    const { sized } = bound;
    const { width, height } = sized.solver.grid;
    const across = Math.ceil(width / PIXEL_WORKGROUP);
    const down = Math.ceil(height / PIXEL_WORKGROUP);

    const inject = encoder.beginComputePass({
      label: 'light-inject',
      timestampWrites: timestampWrites('light-inject'),
    });
    inject.setPipeline(pipelines.splat);
    inject.setBindGroup(0, bound.splat);
    inject.dispatchWorkgroups(Math.ceil(frame.entityCount / SPLAT_WORKGROUP));
    inject.setPipeline(pipelines.measure);
    inject.setBindGroup(0, this.measureGroup(pipelines));
    inject.dispatchWorkgroups(1);
    inject.setPipeline(pipelines.resolve);
    inject.setBindGroup(0, this.resolveGroup(pipelines, sized, frame.canvas, light.field));
    inject.dispatchWorkgroups(across, down);
    inject.end();

    sized.solver.encode(encoder, light.settings.crossfire > 0);

    const finish = encoder.beginComputePass({
      label: 'light-finish',
      timestampWrites: timestampWrites('light-finish'),
    });
    finish.setPipeline(pipelines.finish);
    finish.setBindGroup(0, sized.finish);
    finish.dispatchWorkgroups(across, down);
    finish.end();
  }

  // -------------------------------------------------------------------------
  // Construction
  // -------------------------------------------------------------------------

  /** Never rejects: a failure is logged and leaves `pipelines` null for good. */
  private async load(): Promise<void> {
    const { device } = this;
    try {
      const [grid, solve, view] = await Promise.all([
        compileModule(device, 'lightGrid.wgsl', gridSource),
        compileModule(device, 'lightSolve.wgsl', solveSource),
        compileModule(device, 'lightView.wgsl', viewSource),
      ]);
      if (grid === null || solve === null || view === null) return;

      const compute = (entryPoint: string): Promise<GPUComputePipeline> =>
        device.createComputePipelineAsync({
          label: `light-${entryPoint}`,
          layout: 'auto',
          compute: { module: grid, entryPoint },
        });
      const draw = (
        vertex: string,
        fragment: string,
        blend?: GPUBlendState,
      ): Promise<GPURenderPipeline> =>
        device.createRenderPipelineAsync({
          label: `light-${fragment}`,
          layout: 'auto',
          vertex: { module: view, entryPoint: vertex },
          fragment: {
            module: view,
            entryPoint: fragment,
            targets: [{ format: HDR_FORMAT, ...(blend === undefined ? {} : { blend }) }],
          },
          primitive: { topology: 'triangle-strip', cullMode: 'none' },
        });
      const add = { srcFactor: 'one', dstFactor: 'one', operation: 'add' } as const;

      const [solver, splat, measure, resolve, finish, air, sprites] = await Promise.all([
        createSolverPipelines(device, solve),
        compute('splat'),
        compute('measure'),
        compute('resolve'),
        compute('finish'),
        draw('fullscreen_vs', 'fs_air'),
        draw('vs_sprite', 'fs_sprite', { color: add, alpha: add }),
      ]);
      await this.probe(solver);
      if (this.destroyed) return;
      this.pipelines = { solver, splat, measure, resolve, finish, air, sprites };
    } catch (err) {
      console.error(`Light view is unavailable: ${String(err)}`);
    }
  }

  /**
   * Time a few solves, so that Auto suits the machine rather than its name.
   *
   * The FASTEST of three, because the app is drawing meanwhile and anything
   * else sharing the GPU can only make a solve look slower than it is.
   */
  private async probe(pipelines: SolverPipelines): Promise<void> {
    const grid = gridFor(PROBE_RESOLUTION, 1);
    const solver = new LightSolver(this.device, pipelines, grid, [2, 2]);
    const solves = 4;
    let fastest = Infinity;
    for (let round = 0; round < 3; round++) {
      const start = performance.now();
      const encoder = this.device.createCommandEncoder({ label: 'light-probe' });
      for (let i = 0; i < solves; i++) solver.encode(encoder, true);
      this.device.queue.submit([encoder.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      fastest = Math.min(fastest, (performance.now() - start) / solves);
    }
    solver.destroy();
    this.autoResolution = autoResolution(fastest);
    console.log(
      `Light view: ${fastest.toFixed(1)} ms per ${PROBE_RESOLUTION}^2 solve, ` +
        `so Auto is ${this.autoResolution}^2`,
    );
  }

  private size(
    pipelines: Pipelines,
    grid: LightGrid,
    canvasSize: readonly [number, number],
  ): Sized {
    const key = `${grid.width}x${grid.height} ${canvasSize[0]}x${canvasSize[1]}`;
    if (this.sized?.key === key) return this.sized;
    this.releaseSized();

    const { device } = this;
    const half = worldHalfExtent(canvasSize);
    const solver = new LightSolver(device, pipelines.solver, grid, [2 * half[0], 2 * half[1]]);
    const deposits = device.createBuffer({
      label: 'light-deposits',
      size: grid.width * grid.height * 16,
      usage: GPUBufferUsage.STORAGE,
    });
    const texture = (label: string): GPUTexture =>
      device.createTexture({
        label,
        size: [grid.width, grid.height],
        format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
    const textures = [texture('light'), texture('light-threads')] as const;
    const views = [textures[0].createView(), textures[1].createView()] as const;

    this.sized = {
      key,
      solver,
      deposits,
      textures,
      views,
      finish: this.group('light-finish', pipelines.finish, {
        0: { buffer: this.uniforms },
        8: { buffer: solver.result },
        9: views[0],
        10: views[1],
      }),
      air: this.group('light-air', pipelines.air, {
        0: { buffer: this.uniforms },
        1: views[0],
        2: views[1],
        3: this.sampler,
      }),
      resolve: new WeakMap(),
      field: null,
    };
    return this.sized;
  }

  private bind(pipelines: Pipelines, sized: Sized, entities: GPUBuffer): void {
    if (this.bound?.entities === entities && this.bound.sized === sized) return;
    this.bound = {
      entities,
      sized,
      splat: this.group('light-splat', pipelines.splat, {
        0: { buffer: this.uniforms },
        1: { buffer: entities },
        2: { buffer: sized.deposits },
        3: { buffer: this.stats },
      }),
      sprites: this.group('light-sprites', pipelines.sprites, {
        0: { buffer: this.uniforms },
        1: sized.views[0],
        3: this.sampler,
        4: { buffer: entities },
        5: { buffer: this.stats },
      }),
    };
  }

  private measured: GPUBindGroup | null = null;
  private measureGroup(pipelines: Pipelines): GPUBindGroup {
    this.measured ??= this.group('light-measure', pipelines.measure, {
      0: { buffer: this.uniforms },
      3: { buffer: this.stats },
    });
    return this.measured;
  }

  private resolveGroup(
    pipelines: Pipelines,
    sized: Sized,
    canvas: GPUTextureView,
    field: GPUTextureView,
  ): GPUBindGroup {
    if (sized.field !== field) {
      sized.field = field;
      sized.resolve = new WeakMap();
    }
    let group = sized.resolve.get(canvas);
    if (group === undefined) {
      group = this.group('light-resolve', pipelines.resolve, {
        0: { buffer: this.uniforms },
        2: { buffer: sized.deposits },
        4: { buffer: sized.solver.scene },
        3: { buffer: this.stats },
        5: { buffer: sized.solver.turning },
        6: canvas,
        7: this.sampler,
        11: field,
      });
      sized.resolve.set(canvas, group);
    }
    return group;
  }

  private group(
    label: string,
    pipeline: GPUComputePipeline | GPURenderPipeline,
    resources: Readonly<Record<number, GPUBindingResource>>,
  ): GPUBindGroup {
    return this.device.createBindGroup({
      label,
      layout: pipeline.getBindGroupLayout(0),
      entries: Object.entries(resources).map(([binding, resource]) => ({
        binding: Number(binding),
        resource,
      })),
    });
  }

  private releaseSized(): void {
    if (this.sized === null) return;
    this.sized.solver.destroy();
    this.sized.deposits.destroy();
    for (const texture of this.sized.textures) texture.destroy();
    this.sized = null;
    this.bound = null;
  }

  destroy(): void {
    this.destroyed = true;
    this.releaseSized();
    this.uniforms.destroy();
    this.stats.destroy();
  }
}
