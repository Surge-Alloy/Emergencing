/// <reference types="@webgpu/types" />
import { MAX_PARTICLES, type WorldConfig } from './types';
import { MAX_CELLS } from './spatialGrid';
import type { CompiledRule, SimulationWorld } from './world';
import { buildGridShader, clearGridShader, globalsShader, integrateShader, orderGridShader } from './webgpuKernels';

const UNIFORM_BYTES = 384;
const GLOBAL_OFFSET = 24 * 4;
const GLOBAL_BYTES = 10 * 16;
const RULE_BINDINGS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const scopeMode = { all: 0, groups: 1, selected: 2, range: 3 };

export function canRunOnGpu(config: WorldConfig, rules: readonly CompiledRule[]): boolean {
  return config.computeBackend !== 'cpu' && rules.every(r => !r.spec.enabled ||
    (r.spec.language === 'dsl' && !!r.transpiledWgsl && r.params.length <= 32));
}

// The first 96 bytes mirror SimUniforms, including the integration settings
function packUniforms(world: SimulationWorld, c: WorldConfig, rule?: CompiledRule): ArrayBuffer {
  const data = new ArrayBuffer(UNIFORM_BYTES);
  const uint = new Uint32Array(data), float = new Float32Array(data);
  const { nx, ny, nz } = world.grid, { halfW, halfH, halfD } = c.bounds;
  const scope = rule?.spec.scope, display = rule?.spec.kind === 'color' ? 1 : 0;
  uint.set([c.count, c.dim, c.boundary === 'wrap' ? 0 : 1, world.tick + display,
    scope ? scopeMode[scope.mode] : 0, scope?.groupsMask ?? 255, scope?.rangeStart ?? 0, scope?.rangeEnd ?? 0]);
  float.set([c.dt, world.time + display * c.dt, c.spawnLayout === 'grid' ? world.store.gridPitch : c.cellSize,
    halfW, halfH, halfD], 8);
  uint.set([nx, ny, nz], 14);
  float.set([2 * halfW / nx, 2 * halfH / ny, c.dim === 3 ? 2 * halfD / nz : 1], 17);
  uint.set([c.seed, display], 20);
  float.set([c.damping, c.maxSpeed], 22);
  if (rule && !display) {
    for (let axis = 0; axis < 3; axis++) {
      float[24 + axis] = world.ctx.centerComponent(axis);
      float[28 + axis] = world.ctx.meanVelComponent(axis);
      for (let g = 0; g < 8; g++) float[32 + 4 * g + axis] = world.ctx.groupCenterComponent(g, axis);
    }
  }
  rule?.params.forEach(({ key, defaultValue }, i) => { float[64 + i] = rule.spec.paramValues[key] ?? defaultValue; });
  return data;
}

export class WebGpuAccelerator {
  private lost = false;
  private busy = false;
  private resident?: SimulationWorld;
  private revision = -1;
  private readonly buffers: GPUBuffer[] = [];
  private readonly uniforms: GPUBuffer[] = [];
  private readonly staging: GPUBuffer;
  private readonly pos = new Float32Array(MAX_PARTICLES * 4);
  private readonly vel = new Float32Array(MAX_PARTICLES * 4);
  private readonly meta = new Uint32Array(MAX_PARTICLES);
  private readonly pipelines = new Map<string, GPUComputePipeline | null>();
  private clearGridPipeline!: GPUComputePipeline;
  private buildGridPipeline!: GPUComputePipeline;
  private orderGridPipeline!: GPUComputePipeline;
  private integratePipeline!: GPUComputePipeline;
  private globalsPipeline!: GPUComputePipeline;

  private constructor(private readonly device: GPUDevice) {
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    for (const binding of RULE_BINDINGS) {
      const size = binding === 6 ? MAX_CELLS * 4 : MAX_PARTICLES * (binding === 5 || binding === 7 ? 4 : 16);
      this.buffers[binding] = device.createBuffer({ size, usage });
    }
    this.buffers[11] = device.createBuffer({ size: GLOBAL_BYTES, usage });
    this.staging = device.createBuffer({ size: MAX_PARTICLES * 16 * 5,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    device.lost?.then(() => { this.lost = true; this.resident = undefined; this.pipelines.clear(); });
  }

  static async tryCreate(): Promise<WebGpuAccelerator | null> {
    let device: GPUDevice | undefined;
    try {
      if (typeof navigator === 'undefined' || !('gpu' in navigator) || !navigator.gpu) return null;
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter || adapter.limits?.maxStorageBuffersPerShaderStage < 10) return null;
      device = await adapter.requestDevice({ requiredLimits: { maxStorageBuffersPerShaderStage: 10 } });
      const gpu = new WebGpuAccelerator(device);
      [gpu.clearGridPipeline, gpu.buildGridPipeline, gpu.integratePipeline, gpu.globalsPipeline, gpu.orderGridPipeline] =
        await Promise.all([clearGridShader, buildGridShader, integrateShader, globalsShader, orderGridShader].map(code => gpu.compile(code)));
      if (gpu.lost) return null;
      return gpu;
    } catch {
      device?.destroy?.();
      return null;
    }
  }

  private async compile(code: string): Promise<GPUComputePipeline> {
    const module = this.device.createShaderModule({ code });
    const info = await module.getCompilationInfo?.();
    if (info?.messages.some(m => m.type === 'error')) throw new Error('WebGPU 着色器编译失败');
    const descriptor: GPUComputePipelineDescriptor = { layout: 'auto', compute: { module, entryPoint: 'main' } };
    return this.device.createComputePipelineAsync?.(descriptor) ?? this.device.createComputePipeline(descriptor);
  }

  private async pipeline(code: string): Promise<GPUComputePipeline | null> {
    if (this.pipelines.has(code)) return this.pipelines.get(code)!;
    let result: GPUComputePipeline | null;
    try { result = await this.compile(code); } catch { result = null; }
    // Keep live editing from retaining every old source and pipeline
    if (this.pipelines.size >= 64) this.pipelines.delete(this.pipelines.keys().next().value!);
    this.pipelines.set(code, result);
    return result;
  }

  canRunOnGpu(config: WorldConfig, rules: readonly CompiledRule[]): boolean {
    return !this.lost && canRunOnGpu(config, rules) && rules.every(r =>
      !r.spec.enabled || this.pipelines.get(r.transpiledWgsl!) !== null);
  }

  private upload(world: SimulationWorld): void {
    const dirtyHostToGpu = this.resident !== world || this.revision !== world.hostRevision;
    if (!dirtyHostToGpu) return;
    const s = world.store;
    for (let i = 0; i < s.count; i++) {
      const at = i * 4;
      this.pos[at] = s.posX[i]; this.pos[at + 1] = s.posY[i]; this.pos[at + 2] = s.posZ[i]; this.pos[at + 3] = s.mass[i];
      this.vel[at] = s.velX[i]; this.vel[at + 1] = s.velY[i]; this.vel[at + 2] = s.velZ[i];
      this.meta[i] = s.group[i] | (s.selected[i] << 8);
    }
    const q = this.device.queue;
    q.writeBuffer(this.buffers[1], 0, this.pos.subarray(0, s.count * 4));
    q.writeBuffer(this.buffers[2], 0, this.vel.subarray(0, s.count * 4));
    q.writeBuffer(this.buffers[3], 0, s.mem.subarray(0, s.count * 4));
    q.writeBuffer(this.buffers[5], 0, this.meta.subarray(0, s.count));
  }

  // One uniform buffer per dispatch slot: queue writes precede the entire submission
  private uniform(index: number, data: ArrayBuffer): GPUBuffer {
    const buffer = this.uniforms[index] ??= this.device.createBuffer({
      size: UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  }

  private dispatch(encoder: GPUCommandEncoder, pipeline: GPUComputePipeline, uniform: GPUBuffer,
    bindings: number[], count: number): void {
    const entries = [0, ...bindings].map(binding => ({
      binding, resource: { buffer: binding === 0 ? uniform : this.buffers[binding] },
    }));
    const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(count / 64));
    pass.end();
  }

  private encode(world: SimulationWorld, c: WorldConfig, rules: CompiledRule[], pipelines: GPUComputePipeline[]): number {
    const encoder = this.device.createCommandEncoder();
    const { nx, ny, nz } = world.grid;
    const size = c.count * 16;
    const base = this.uniform(0, packUniforms(world, c));
    const uniforms = rules.map((r, i) => this.uniform(i + 1, packUniforms(world, c, r)));
    const grid = (uniform: GPUBuffer, displayOnly: boolean) => {
      this.dispatch(encoder, this.clearGridPipeline, uniform, [6, 8, 9, 10], Math.max(c.count, nx * ny * nz));
      this.dispatch(encoder, this.buildGridPipeline, uniform, [1, 6, 7], c.count);
      if (rules.some(r => (r.spec.kind === 'color') === displayOnly && r.transpiledWgsl!.includes('within(&'))) {
        this.dispatch(encoder, this.orderGridPipeline, uniform, [6, 7], nx * ny * nz);
      }
    };
    grid(base, false);
    for (let i = 0; i < rules.length; i++) {
      if (rules[i].spec.kind === 'color') continue;
      this.dispatch(encoder, pipelines[i], uniforms[i], RULE_BINDINGS, c.count);
      encoder.copyBufferToBuffer(this.buffers[4], 0, this.buffers[3], 0, size);
    }
    this.dispatch(encoder, this.integratePipeline, base, [1, 2, 8, 9], c.count);
    const color = rules.findIndex(r => r.spec.kind === 'color');
    if (color !== -1) {
      // Preserve motion colors so paused edits can re-evaluate only display rules
      encoder.copyBufferToBuffer(this.buffers[10], 0, this.staging, 4 * size, size);
      grid(uniforms[color], true);
      this.dispatch(encoder, this.globalsPipeline, base, [1, 2, 5, 11], 64);
      for (let i = color; i < rules.length; i++) {
        if (rules[i].spec.kind !== 'color') continue;
        encoder.copyBufferToBuffer(this.buffers[11], 0, uniforms[i], GLOBAL_OFFSET, GLOBAL_BYTES);
        this.dispatch(encoder, pipelines[i], uniforms[i], RULE_BINDINGS, c.count);
      }
    }
    [1, 2, 3, 10].forEach((binding, i) => {
      encoder.copyBufferToBuffer(this.buffers[binding], 0, this.staging, size * i, size);
    });
    this.device.queue.submit([encoder.finish()]);
    return size * (color === -1 ? 4 : 5);
  }

  async stepAndSync(world: SimulationWorld): Promise<boolean> {
    if (this.busy) throw new Error('WebGPU 计算尚未完成');
    const c = world.getConfig(), rules = world.compiledRules.filter(r => r.spec.enabled);
    if (!c.count || world.hasEnabledJs || world.hasCompileFailure || !this.canRunOnGpu(c, rules)) {
      const failed = rules.some(r => r.transpiledWgsl && this.pipelines.get(r.transpiledWgsl) === null);
      world.stepFallback(this.lost ? 'WebGPU 设备已断开 / CPU 运行' :
        failed ? 'WebGPU 规则编译失败 / CPU 运行' : '计算条件不符 / CPU 运行');
      return false;
    }
    this.busy = true;
    try {
      const pipelines: GPUComputePipeline[] = [];
      for (const r of rules) {
        const pipeline = await this.pipeline(r.transpiledWgsl!);
        if (!pipeline) { world.stepFallback('WebGPU 规则编译失败 / CPU 运行'); return false; }
        pipelines.push(pipeline);
      }
      world.grid.configure(c.cellSize, c.dim, c.boundary, c.bounds);
      world.ctx.prepareGlobals(c.dim);
      this.upload(world);
      this.device.pushErrorScope?.('validation');
      let bytes: number;
      try { bytes = this.encode(world, c, rules, pipelines); }
      finally {
        const error = await this.device.popErrorScope?.();
        if (error) throw error;
      }
      await this.staging.mapAsync(GPUMapMode.READ, 0, bytes);
      try {
        if (this.lost) throw new Error('WebGPU 设备已断开');
        const data = new Float32Array(this.staging.getMappedRange(0, bytes));
        // Discard partial results before touching the host if any invocation ran out of budget
        for (let at = 12 * c.count + 3; at < 16 * c.count; at += 4) {
          if (data[at] < 0) {
            this.resident = undefined;
            world.stepFallback('WebGPU 循环超限 / CPU 运行');
            return false;
          }
        }
        world.commitGpuFrame(data, rules.some(r => r.spec.kind === 'color'));
        this.resident = world;
        this.revision = world.hostRevision;
      } finally { this.staging.unmap(); }
      return true;
    } catch {
      this.resident = undefined;
      world.stepFallback('WebGPU 计算异常 / CPU 运行');
      return false;
    } finally { this.busy = false; }
  }
}
