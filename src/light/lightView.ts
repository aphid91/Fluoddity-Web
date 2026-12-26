/**
 * Light view: the particles as lamps, matter and shadow, lit by each other.
 *
 * Owned by the Camera, as the third way it can draw the world. Usually once per
 * displayed frame, the particles are poured onto a grid over the world, the light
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
 * The same goes for the parts that are off until someone turns them on: the static
 * lights (`edgeLights.ts`) and Bounce Light. Each is compiled when first wanted,
 * the picture doing without until then, and while off none of its
 * passes run.
 *
 * ## One solve per displayed frame, unless asked
 *
 * Motion blur renders several moments and averages them. The light moves too
 * little between those moments to be worth solving for each while someone waits;
 * the sprites, drawn per sample, are what the eye follows. A recording can ask
 * for one solve per sample all the same: see `LightFrame.perSample`.
 */

import { HDR_FORMAT } from '../app/renderTargets.ts';
import { timestampWrites } from '../gpu/passTimer.ts';
import { compileModule } from '../gpu/shaderModule.ts';
import { worldHalfExtent } from '../particleSystem/coords.ts';
import type { CameraFrame } from '../camera/camera.ts';
import { type LightGrid, autoAlternates, autoResolution, gridFor, jitters, resolutionFor } from './lightMath.ts';
import { LightSolver, type SolverPipelines, createSolverPipelines } from './lightSolver.ts';
import {
  LIGHT_SHIFT_OFFSET,
  LIGHT_UNIFORM_SIZE,
  type LightSettings,
  packLightUniforms,
  trailUniforms,
} from './lightUniforms.ts';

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
  /** Whether time is passing. */
  readonly running: boolean;
  /** Solve the light for every motion-blur sample, not just the frame's first. */
  readonly perSample: boolean;
  /** ... each with the grid in a different place, to smooth it out: see `jitters`. */
  readonly jitter: boolean;
  /** Whether this is for a video, which is solved in full whatever Alternate Sweeps says. */
  readonly recorded: boolean;
  /**
   * Whether the world has started over in this frame, before anything is drawn.
   * Light from before it did would be light from a world that no longer exists.
   */
  readonly fresh: boolean;
}

interface Pipelines {
  readonly solver: SolverPipelines;
  readonly survey: GPUComputePipeline;
  readonly splat: GPUComputePipeline;
  readonly measure: GPUComputePipeline;
  readonly resolve: GPUComputePipeline;
  readonly finish: GPUComputePipeline;
  readonly air: GPURenderPipeline;
  readonly sprites: GPURenderPipeline;
  /** For the pipelines below, which are built from it later. */
  readonly grid: GPUShaderModule;
  readonly solve: GPUShaderModule;
  readonly view: GPUShaderModule;
}

/** What replaces the solve and what follows it while a feature that is in them is on. */
interface Variant {
  /** With static lights, and with Trail Fog. */
  readonly lit: boolean;
  readonly fog: boolean;
  readonly solver: SolverPipelines;
  readonly finish: GPUComputePipeline;
  /** The air with fog in it, or null without. */
  readonly air: GPURenderPipeline | null;
}
interface BouncePipelines {
  readonly colors: GPUComputePipeline;
  readonly bounce: GPUComputePipeline;
  readonly bounceFog: GPUComputePipeline;
}

/** Pipelines not built until `get` is first called, which returns null until they are. */
class Lazy<T> {
  private value: T | null = null;
  private asked = false;
  private readonly name: string;
  private readonly build: () => Promise<T | null>;

  constructor(name: string, build: () => Promise<T | null>) {
    this.name = name;
    this.build = build;
  }

  get(): T | null {
    if (!this.asked) {
      this.asked = true;
      this.build().then(
        (value) => { this.value = value; },
        (err: unknown) => console.error(`${this.name} is unavailable: ${String(err)}`),
      );
    }
    return this.value;
  }
}

/** Everything whose size follows the light grid. Replaced whole. */
interface Sized {
  readonly key: string;
  readonly solver: LightSolver;
  readonly deposits: GPUBuffer;
  /** How bright each pixel has been lately: see `finish` in lightGrid.wgsl. */
  readonly memory: GPUBuffer;
  /** The light, and the extinction it was solved with. */
  readonly textures: readonly [GPUTexture, GPUTexture];
  readonly finish: GPUBindGroup;
  readonly air: GPUBindGroup;
  readonly views: readonly [GPUTextureView, GPUTextureView];
  /** The groups of each `Variant` that has been on; then what Trail Fog draws in, and Bounce Light. */
  readonly variants: Map<Variant, VariantGroups>;
  fog: GPUTexture | null;
  bodies: GPUBuffer | null;
}

interface VariantGroups {
  readonly finish: GPUBindGroup;
  readonly air: GPUBindGroup | null;
}

/** The groups that read the canvas, of which there are two: `Camera.canvasGroups`. */
interface CanvasGroups {
  readonly survey: GPUBindGroup;
  readonly splat: GPUBindGroup;
  readonly resolve: GPUBindGroup;
  readonly sprites: GPUBindGroup;
}

/** What those groups were built from. A world rebuild replaces both. */
interface Bound {
  readonly sized: Sized;
  readonly entities: GPUBuffer;
  readonly field: GPUTextureView;
  readonly groups: WeakMap<GPUTextureView, CanvasGroups>;
  bounce: {
    readonly colors: GPUBindGroup;
    readonly bounce: GPUBindGroup;
    bounceFog: GPUBindGroup | null;
  } | null;
}

/** `DROPDOWN_MODES.lightAlternate` in ui/settingsSpec.ts. */
const ALTERNATE_AUTO = 0;
const ALTERNATE_ON = 2;
/** One `shift`, in bytes. */
const SHIFT_SIZE = 16;
/** `STATS_WORDS` in lightCommon.wgsl, in bytes. */
const STATS_SIZE = 516 * 4;
/** `RANK_WORDS`, likewise. */
const RANKS_SIZE = 514 * 4;
/** `SURVEYED` in lightGrid.wgsl. */
const SURVEYED = 65536;
/** Grid the machine is timed at before Auto picks one. */
const PROBE_RESOLUTION = 256;
/** Words per pixel that `splat` adds into. */
const DEPOSITS = 6;
/** `@workgroup_size(256)` in lightGrid.wgsl's `survey` and `splat`. */
const SPLAT_WORKGROUP = 256;
/** `@workgroup_size(8, 8)` in its two per-pixel kernels. */
const PIXEL_WORKGROUP = 8;
export class LightView {
  private readonly device: GPUDevice;
  private readonly uniforms: GPUBuffer;
  private readonly stats: GPUBuffer;
  private readonly ranks: GPUBuffer;
  private readonly sampler: GPUSampler;

  private loading: Promise<void> | null = null;
  private pipelines: Pipelines | null = null;
  /** What Auto means here: a guess until the probe reports. */
  private autoResolution = PROBE_RESOLUTION;
  private solveMs = 0;
  /** Whether this frame solves only half the rays: see `LightSolver.encode`. */
  private alternate = false;

  private sized: Sized | null = null;
  private bound: Bound | null = null;
  private solved = false;
  /** `shift` for each of a jittered frame's solves, and how many are left to come. */
  private shifts: GPUBuffer | null = null;
  private solves = 0;
  private solvesDone = 0;
  /** Where the grid was in the latest solve. */
  private lastShift: readonly [number, number] = [0, 0];
  /** Whether the next solve has to start without a past: see `forget`. */
  private forgetting = false;
  /** What this frame has static lights or fog with, if it has; and Bounce Light. */
  private variant: Variant | null = null;
  private bouncing: BouncePipelines | null = null;
  private readonly lazyLit = new Lazy('Static light', () => this.loadVariant(true, false));
  private readonly lazyFog = new Lazy('Trail Fog', () => this.loadVariant(false, true));
  private readonly lazyLitFog = new Lazy('Trail Fog', () => this.loadVariant(true, true));
  private readonly lazyBounce = new Lazy('Bounce Light', () => this.loadBounce());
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
    this.ranks = device.createBuffer({
      label: 'light-ranks',
      size: RANKS_SIZE,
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
   * Drop the light of the past before the next solve, whenever that comes: the
   * view may be closed when the world is reset, and opened later.
   *
   * The ranks and the average trail stay. They hold no light, only the scale
   * signals are read on, and a population one step old is a poor one to set that
   * by: its brains have hardly spoken, and it has laid no trails.
   */
  forget(): void {
    this.forgetting = true;
  }

  /**
   * Get ready to draw this frame, before its encoder opens. False when it cannot
   * -- still compiling, or a shader failed -- and the caller should draw
   * something else. `samples` is how many times `render` will be called.
   */
  prepare(
    frame: CameraFrame,
    view: { pan: readonly [number, number]; zoom: number },
    samples: number,
  ): boolean {
    this.solved = false;
    this.solves = 0;
    const light = frame.light;
    if (light === undefined) return false;
    this.loading ??= this.load();
    if (this.pipelines === null) return false;

    const aspect = frame.canvasSize[0] / frame.canvasSize[1];
    const resolution = resolutionFor(light.settings.quality) ?? this.autoResolution;
    const sized = this.size(this.pipelines, gridFor(resolution, aspect), frame.canvasSize);
    this.bind(sized, frame.entities, light.field);
    this.prepareVariant(sized, light.settings);
    const wraps = light.wraps && this.variant?.lit !== true;
    sized.solver.setFrame(
      wraps,
      trailUniforms(light.settings, sized.solver.grid, frame.canvasSize),
    );
    this.alternate =
      !light.recorded &&
      (light.settings.alternate === ALTERNATE_ON ||
        (light.settings.alternate === ALTERNATE_AUTO &&
          autoAlternates(this.solveMs, sized.solver.grid)));
    this.bouncing = light.settings.bounce > 0 ? this.lazyBounce.get() : null;

    const solves = light.perSample ? samples : 1;
    const jittered = light.jitter && solves > 1;
    const shift = jittered ? this.prepareShifts(solves) : ([0, 0, ...this.lastShift] as const);
    this.lastShift = jittered ? this.lastShift : [0, 0];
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
        running: light.running,
        solves,
        shift,
        comesRound: jittered && wraps,
      }),
    );
    return true;
  }

  /**
   * Lay out where each of this frame's solves has the grid. In a buffer of their
   * own, to be copied in one by one: they all go in one submission, which a write
   * to the uniforms cannot get into the middle of.
   */
  private prepareShifts(solves: number): readonly [number, number, number, number] {
    const size = solves * SHIFT_SIZE;
    if (this.shifts === null || this.shifts.size < size) {
      this.shifts?.destroy();
      this.shifts = this.device.createBuffer({
        label: 'light-shifts',
        size,
        usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
    }
    const table = new Float32Array(solves * 4);
    jitters(solves).forEach((place, i) => {
      table.set([...place, ...this.lastShift], i * 4);
      this.lastShift = place;
    });
    this.device.queue.writeBuffer(this.shifts, 0, table);
    this.solves = solves;
    this.solvesDone = 0;
    return [table[0]!, table[1]!, table[2]!, table[3]!];
  }

  /** Static lights and fog are in the solve itself, which has to be one with them. */
  private prepareVariant(sized: Sized, s: LightSettings): void {
    const lit = s.bar > 0 || s.sun > 0;
    const fog = s.fog > 0;
    // While one with both is still compiling, one with either will do.
    const variant =
      (lit && fog ? this.lazyLitFog.get() : null) ??
      (lit ? this.lazyLit.get() : null) ??
      (fog ? this.lazyFog.get() : null);
    this.variant = variant;
    sized.solver.usePipelines(
      variant?.solver ?? this.pipelines!.solver,
      variant?.lit !== true
        ? null
        : {
            barTurn: s.barAngle / 360,
            barSpan: s.barSpan,
            sunTurn: s.sunAngle / 360,
            sunSpread: (s.sunSoftness * Math.PI) / 180,
          },
    );
  }

  private variantGroups(sized: Sized, variant: Variant): VariantGroups {
    const known = sized.variants.get(variant);
    if (known !== undefined) return known;
    const fog = this.fogTexture(sized).createView();
    const finish: Record<number, GPUBindingResource> = {
      0: { buffer: this.uniforms },
      8: { buffer: sized.solver.result },
      9: sized.views[0],
      15: { buffer: sized.memory },
    };
    if (variant.lit) finish[17] = { buffer: sized.solver.outsideResult };
    if (variant.fog) {
      finish[5] = { buffer: sized.solver.vectors };
      finish[18] = fog;
    }
    const groups = {
      finish: this.group('light-finish', variant.finish, finish),
      air:
        variant.air === null
          ? null
          : this.group('light-air', variant.air, {
              0: { buffer: this.uniforms },
              1: sized.views[0],
              3: this.sampler,
              7: fog,
            }),
    };
    sized.variants.set(variant, groups);
    return groups;
  }

  /** Another view is showing, so the light goes out of date. */
  rest(): void {
    if (this.sized !== null) this.sized.solver.stale = true;
  }

  /** Draw one sample. Only after a `prepare` that returned true. */
  render(encoder: GPUCommandEncoder, target: GPUTextureView, frame: CameraFrame): void {
    const { pipelines, bound } = this;
    if (pipelines === null || bound === null || frame.light === undefined) return;
    const { sized } = bound;
    const groups = this.canvasGroups(pipelines, bound, frame.canvas);

    if (this.forgetting) {
      this.clearPast(encoder, sized);
      this.forgetting = false;
    }
    if (!this.solved || frame.light.perSample) {
      if (this.shifts !== null && this.solvesDone < this.solves) {
        const from = this.solvesDone++ * SHIFT_SIZE;
        encoder.copyBufferToBuffer(
          this.shifts, from, this.uniforms, LIGHT_SHIFT_OFFSET, SHIFT_SIZE,
        );
      }
      this.solve(encoder, pipelines, bound, groups, frame.entityCount);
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
    const foggy = this.variant?.air ?? null;
    pass.setPipeline(foggy ?? pipelines.air);
    pass.setBindGroup(0, foggy === null ? sized.air : this.variantGroups(sized, this.variant!).air!);
    pass.draw(4);
    pass.setPipeline(pipelines.sprites);
    pass.setBindGroup(0, groups.sprites);
    pass.draw(4, frame.entityCount);
    pass.end();
  }

  /** Everything a solve reads that an earlier one wrote. `resolve` knows zeros. */
  private clearPast(encoder: GPUCommandEncoder, sized: Sized): void {
    sized.solver.stale = true;
    encoder.clearBuffer(sized.solver.scene);
    encoder.clearBuffer(sized.memory);
    encoder
      .beginRenderPass({
        label: 'light-forget',
        colorAttachments: [
          ...sized.views,
          ...(sized.fog === null ? [] : [sized.fog.createView()]),
        ].map((view) => ({
          view,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear' as const,
          storeOp: 'store' as const,
        })),
      })
      .end();
  }

  private solve(
    encoder: GPUCommandEncoder,
    pipelines: Pipelines,
    bound: Bound,
    groups: CanvasGroups,
    entityCount: number,
  ): void {
    const { sized } = bound;
    const { variant, bouncing } = this;
    const bounce = bouncing === null ? null : this.bounceGroups(bouncing, bound);
    const { width, height } = sized.solver.grid;
    const across = Math.ceil(width / PIXEL_WORKGROUP);
    const down = Math.ceil(height / PIXEL_WORKGROUP);

    const inject = encoder.beginComputePass({
      label: 'light-inject',
      timestampWrites: timestampWrites('light-inject'),
    });
    inject.setPipeline(pipelines.survey);
    inject.setBindGroup(0, groups.survey);
    inject.dispatchWorkgroups(Math.ceil(Math.min(entityCount, SURVEYED) / SPLAT_WORKGROUP));
    inject.setPipeline(pipelines.measure);
    inject.setBindGroup(0, this.measureGroup(pipelines));
    inject.dispatchWorkgroups(1);
    inject.setPipeline(pipelines.splat);
    inject.setBindGroup(0, groups.splat);
    inject.dispatchWorkgroups(Math.ceil(entityCount / SPLAT_WORKGROUP));
    if (bouncing !== null && bounce !== null) {
      inject.setPipeline(bouncing.colors);
      inject.setBindGroup(0, bounce.colors);
      inject.dispatchWorkgroups(Math.ceil(entityCount / SPLAT_WORKGROUP));
    }
    inject.setPipeline(pipelines.resolve);
    inject.setBindGroup(0, groups.resolve);
    inject.dispatchWorkgroups(across, down);
    if (bouncing !== null && bounce !== null) {
      if (variant?.fog === true) {
        bounce.bounceFog ??= this.group('light-bounce', bouncing.bounceFog, {
          ...this.bounceResources(bound),
          19: this.fogTexture(sized).createView(),
        });
        inject.setPipeline(bouncing.bounceFog);
        inject.setBindGroup(0, bounce.bounceFog);
      } else {
        inject.setPipeline(bouncing.bounce);
        inject.setBindGroup(0, bounce.bounce);
      }
      inject.dispatchWorkgroups(across, down);
    }
    inject.end();

    sized.solver.encode(encoder, this.alternate);

    const finish = encoder.beginComputePass({
      label: 'light-finish',
      timestampWrites: timestampWrites('light-finish'),
    });
    finish.setPipeline(variant?.finish ?? pipelines.finish);
    finish.setBindGroup(0, variant === null ? sized.finish : this.variantGroups(sized, variant).finish);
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

      const compute = (entryPoint: string) => this.gridPipeline(grid, entryPoint);
      const draw = (vertex: string, fragment: string, blend?: GPUBlendState) =>
        this.drawPipeline(view, vertex, fragment, blend);
      const add = { srcFactor: 'one', dstFactor: 'one', operation: 'add' } as const;

      const [solver, survey, splat, measure, resolve, finish, air, sprites] = await Promise.all([
        createSolverPipelines(device, solve, false, false),
        compute('survey'),
        compute('splat'),
        compute('measure'),
        compute('resolve'),
        compute('finish'),
        draw('fullscreen_vs', 'fs_air'),
        draw('vs_sprite', 'fs_sprite', { color: add, alpha: add }),
      ]);
      await this.probe(solver);
      if (this.destroyed) return;
      this.pipelines = { solver, survey, splat, measure, resolve, finish, air, sprites, grid, solve, view };
    } catch (err) {
      console.error(`Light view is unavailable: ${String(err)}`);
    }
  }

  private gridPipeline(module: GPUShaderModule, entryPoint: string): Promise<GPUComputePipeline> {
    return this.device.createComputePipelineAsync({
      label: `light-${entryPoint}`,
      layout: 'auto',
      compute: { module, entryPoint },
    });
  }

  private drawPipeline(
    module: GPUShaderModule,
    vertex: string,
    fragment: string,
    blend?: GPUBlendState,
  ): Promise<GPURenderPipeline> {
    return this.device.createRenderPipelineAsync({
      label: `light-${fragment}`,
      layout: 'auto',
      vertex: { module, entryPoint: vertex },
      fragment: {
        module,
        entryPoint: fragment,
        targets: [{ format: HDR_FORMAT, ...(blend === undefined ? {} : { blend }) }],
      },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
    });
  }

  /** These are only asked for once `pipelines` is there. */
  private async loadVariant(lit: boolean, fog: boolean): Promise<Variant> {
    const { grid, solve, view } = this.pipelines!;
    const [solver, finish, air] = await Promise.all([
      createSolverPipelines(this.device, solve, lit, fog),
      this.gridPipeline(grid, `finish${lit ? '_lit' : ''}${fog ? '_fog' : ''}`),
      fog ? this.drawPipeline(view, 'fullscreen_vs', 'fs_air_fog') : null,
    ]);
    return { lit, fog, solver, finish, air };
  }

  private async loadBounce(): Promise<BouncePipelines> {
    const { grid } = this.pipelines!;
    const [colors, bounce, bounceFog] = await Promise.all([
      this.gridPipeline(grid, 'colors'),
      this.gridPipeline(grid, 'bounce'),
      this.gridPipeline(grid, 'bounce_fog'),
    ]);
    return { colors, bounce, bounceFog };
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
      for (let i = 0; i < solves; i++) solver.encode(encoder);
      this.device.queue.submit([encoder.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      fastest = Math.min(fastest, (performance.now() - start) / solves);
    }
    solver.destroy();
    this.autoResolution = autoResolution(fastest);
    this.solveMs = fastest;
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
      size: grid.width * grid.height * DEPOSITS * 4,
      usage: GPUBufferUsage.STORAGE,
    });
    const memory = device.createBuffer({
      label: 'light-memory',
      size: grid.width * grid.height * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const texture = (label: string): GPUTexture =>
      device.createTexture({
        label,
        size: [grid.width, grid.height],
        format: 'rgba16float',
        usage:
          GPUTextureUsage.STORAGE_BINDING |
          GPUTextureUsage.TEXTURE_BINDING |
          // Only so that `clearPast` can clear it.
          GPUTextureUsage.RENDER_ATTACHMENT,
      });
    const textures = [texture('light'), texture('light-matter')] as const;
    const views = [textures[0].createView(), textures[1].createView()] as const;

    this.sized = {
      key,
      solver,
      deposits,
      memory,
      textures,
      views,
      finish: this.group('light-finish', pipelines.finish, {
        0: { buffer: this.uniforms },
        8: { buffer: solver.result },
        9: views[0],
        15: { buffer: memory },
      }),
      air: this.group('light-air', pipelines.air, {
        0: { buffer: this.uniforms },
        1: views[0],
        3: this.sampler,
      }),
      variants: new Map(),
      fog: null,
      bodies: null,
    };
    return this.sized;
  }

  private bind(sized: Sized, entities: GPUBuffer, field: GPUTextureView): void {
    const { bound } = this;
    if (bound?.entities === entities && bound.sized === sized && bound.field === field) return;
    this.bound = { sized, entities, field, groups: new WeakMap(), bounce: null };
  }

  private bounceGroups(
    pipelines: BouncePipelines,
    bound: Bound,
  ): NonNullable<Bound['bounce']> {
    const { sized } = bound;
    const { width, height } = sized.solver.grid;
    sized.bodies ??= this.device.createBuffer({
      label: 'light-bodies',
      size: width * height * 12,
      usage: GPUBufferUsage.STORAGE,
    });
    const bodies = { buffer: sized.bodies };
    bound.bounce ??= {
      colors: this.group('light-colors', pipelines.colors, {
        0: { buffer: this.uniforms },
        1: { buffer: bound.entities },
        16: bodies,
      }),
      bounce: this.group('light-bounce', pipelines.bounce, this.bounceResources(bound)),
      bounceFog: null,
    };
    return bound.bounce;
  }

  /** Once `bodies` is there. */
  private bounceResources({ sized, field }: Bound): Record<number, GPUBindingResource> {
    return {
      0: { buffer: this.uniforms },
      4: { buffer: sized.solver.scene },
      5: { buffer: sized.solver.vectors },
      7: this.sampler,
      11: field,
      12: sized.views[0],
      16: { buffer: sized.bodies! },
    };
  }

  private fogTexture(sized: Sized): GPUTexture {
    const { width, height } = sized.solver.grid;
    sized.fog ??= this.device.createTexture({
      label: 'light-fog',
      size: [width, height],
      format: 'rgba16float',
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT, // For `clearPast`.
    });
    return sized.fog;
  }

  private canvasGroups(
    pipelines: Pipelines,
    bound: Bound,
    canvas: GPUTextureView,
  ): CanvasGroups {
    const known = bound.groups.get(canvas);
    if (known !== undefined) return known;
    const { sized, entities, field } = bound;
    const uniforms = { buffer: this.uniforms };
    const stats = { buffer: this.stats };
    const ranks = { buffer: this.ranks };
    // The last solve's light, for the signals that are about a particle's surroundings.
    const around = { 6: canvas, 7: this.sampler, 12: sized.views[0], 13: sized.views[1] };
    const groups: CanvasGroups = {
      survey: this.group('light-survey', pipelines.survey, {
        ...around,
        0: uniforms,
        1: { buffer: entities },
        3: stats,
      }),
      splat: this.group('light-splat', pipelines.splat, {
        ...around,
        0: uniforms,
        1: { buffer: entities },
        2: { buffer: sized.deposits },
        14: ranks,
      }),
      resolve: this.group('light-resolve', pipelines.resolve, {
        0: uniforms,
        2: { buffer: sized.deposits },
        3: stats,
        4: { buffer: sized.solver.scene },
        5: { buffer: sized.solver.vectors },
        6: canvas,
        7: this.sampler,
        10: sized.views[1],
        11: field,
      }),
      sprites: this.group('light-sprites', pipelines.sprites, {
        0: uniforms,
        1: sized.views[0],
        2: sized.views[1],
        3: this.sampler,
        4: { buffer: entities },
        5: ranks,
        6: canvas,
      }),
    };
    bound.groups.set(canvas, groups);
    return groups;
  }

  private measured: GPUBindGroup | null = null;
  private measureGroup(pipelines: Pipelines): GPUBindGroup {
    this.measured ??= this.group('light-measure', pipelines.measure, {
      0: { buffer: this.uniforms },
      3: { buffer: this.stats },
      14: { buffer: this.ranks },
    });
    return this.measured;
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
    this.sized.memory.destroy();
    this.sized.bodies?.destroy();
    this.sized.fog?.destroy();
    for (const texture of this.sized.textures) texture.destroy();
    this.sized = null;
    this.bound = null;
  }

  destroy(): void {
    this.destroyed = true;
    this.releaseSized();
    this.uniforms.destroy();
    this.shifts?.destroy();
    this.stats.destroy();
    this.ranks.destroy();
  }
}
