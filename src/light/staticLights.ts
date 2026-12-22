/**
 * The GPU side of the Bar and the Sun: a shadow map, and the sum of their light.
 *
 * `beams.ts` says where the light comes from, `shaders/lightStatic.wgsl` how it is
 * followed. Made only when one of them is first turned on, and not run while both
 * are off.
 */

import { timestampWrites } from '../gpu/passTimer.ts';
import { compileModule } from '../gpu/shaderModule.ts';
import { type Beam, MAX_BEAMS, beamMapSize } from './beams.ts';
import type { LightGrid } from './lightMath.ts';

import staticSource from './shaders/lightStatic.wgsl';

/** `Beam` in the shader, and the alignment a dynamic offset needs. */
const BEAM_FLOATS = 16;
const BEAM_STRIDE = 256;
const LIGHTS = 2;
/** `@workgroup_size(64)` on `march`, `@workgroup_size(8, 8)` on `shine`. */
const MARCH_WORKGROUP = 64;
const SHINE_WORKGROUP = 8;

export interface StaticPipelines {
  readonly march: GPUComputePipeline;
  readonly shine: GPUComputePipeline;
}

/** Null when the shader does not compile, which `compileModule` reports. */
export async function createStaticPipelines(device: GPUDevice): Promise<StaticPipelines | null> {
  const module = await compileModule(device, 'lightStatic.wgsl', staticSource);
  if (module === null) return null;
  const visibility = GPUShaderStage.COMPUTE;
  const beam: GPUBindGroupLayoutEntry = {
    binding: 0,
    visibility,
    buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: BEAM_FLOATS * 4 },
  };
  const sampler: GPUBindGroupLayoutEntry = { binding: 2, visibility, sampler: {} };
  const build = (
    entryPoint: string,
    entries: GPUBindGroupLayoutEntry[],
  ): Promise<GPUComputePipeline> =>
    device.createComputePipelineAsync({
      label: `light-${entryPoint}`,
      // Explicit, because an automatic layout never has dynamic offsets.
      layout: device.createPipelineLayout({
        bindGroupLayouts: [device.createBindGroupLayout({ label: `light-${entryPoint}`, entries })],
      }),
      compute: { module, entryPoint },
    });
  const [march, shine] = await Promise.all([
    build('march', [
      beam,
      { binding: 1, visibility, texture: {} },
      sampler,
      { binding: 3, visibility, storageTexture: { format: 'rgba16float' } },
    ]),
    build('shine', [
      beam,
      sampler,
      { binding: 4, visibility, texture: {} },
      { binding: 5, visibility, buffer: { type: 'storage' } },
    ]),
  ]);
  return { march, shine };
}

export class StaticLights {
  /** Per pixel, (Y, C): what `finish_lit` in lightGrid.wgsl reads. */
  readonly light: GPUBuffer;

  private readonly device: GPUDevice;
  private readonly pipelines: StaticPipelines;
  private readonly grid: LightGrid;
  private readonly half: readonly [number, number];
  private readonly map: GPUTexture;
  private readonly uniforms: GPUBuffer;
  private readonly marchGroup: GPUBindGroup;
  private readonly shineGroup: GPUBindGroup;
  private count = 0;

  /** `half` is the world's half extent, `matter` what `resolve` wrote. */
  constructor(
    device: GPUDevice,
    pipelines: StaticPipelines,
    grid: LightGrid,
    half: readonly [number, number],
    matter: GPUTextureView,
  ) {
    this.device = device;
    this.pipelines = pipelines;
    this.grid = grid;
    this.half = half;
    const { rays, steps } = beamMapSize(grid);
    this.map = device.createTexture({
      label: 'light-static-map',
      size: [rays, steps],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.light = device.createBuffer({
      label: 'light-static',
      size: grid.width * grid.height * 16,
      usage: GPUBufferUsage.STORAGE,
    });
    this.uniforms = device.createBuffer({
      label: 'light-static-beams',
      size: LIGHTS * MAX_BEAMS * BEAM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const sampler = device.createSampler({
      label: 'light-static',
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'clamp-to-edge',
    });
    const beam = { binding: 0, resource: { buffer: this.uniforms, size: BEAM_FLOATS * 4 } };
    const map = this.map.createView();
    this.marchGroup = device.createBindGroup({
      label: 'light-march',
      layout: pipelines.march.getBindGroupLayout(0),
      entries: [
        beam,
        { binding: 1, resource: matter },
        { binding: 2, resource: sampler },
        { binding: 3, resource: map },
      ],
    });
    this.shineGroup = device.createBindGroup({
      label: 'light-shine',
      layout: pipelines.shine.getBindGroupLayout(0),
      entries: [
        beam,
        { binding: 2, resource: sampler },
        { binding: 4, resource: map },
        { binding: 5, resource: { buffer: this.light } },
      ],
    });
  }

  /** What to light this frame with: at least one. Before the encoder opens. */
  setBeams(beams: readonly Beam[]): void {
    this.count = beams.length;
    const data = new Float32Array((beams.length * BEAM_STRIDE) / 4);
    beams.forEach((b, i) => {
      data.set(
        [
          ...b.origin, b.facing, b.spread,
          b.near, b.far, b.power, b.blur,
          ...b.rgb, i === 0 ? 1 : 0,
          ...this.half, this.grid.width, this.grid.height,
        ],
        (i * BEAM_STRIDE) / 4,
      );
    });
    this.device.queue.writeBuffer(this.uniforms, 0, data);
  }

  encode(encoder: GPUCommandEncoder): void {
    const { march, shine } = this.pipelines;
    const pass = encoder.beginComputePass({
      label: 'light-static',
      timestampWrites: timestampWrites('light-static'),
    });
    for (let i = 0; i < this.count; i++) {
      pass.setPipeline(march);
      pass.setBindGroup(0, this.marchGroup, [i * BEAM_STRIDE]);
      pass.dispatchWorkgroups(Math.ceil(this.map.width / MARCH_WORKGROUP));
      pass.setPipeline(shine);
      pass.setBindGroup(0, this.shineGroup, [i * BEAM_STRIDE]);
      pass.dispatchWorkgroups(
        Math.ceil(this.grid.width / SHINE_WORKGROUP),
        Math.ceil(this.grid.height / SHINE_WORKGROUP),
      );
    }
    pass.end();
  }

  destroy(): void {
    this.map.destroy();
    this.light.destroy();
    this.uniforms.destroy();
  }
}
