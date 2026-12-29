/// <reference types="@webgpu/types" />
import { MAX_PARTICLES, type WorldConfig } from './types';
import { MAX_CELLS } from './spatialGrid';
import type { CompiledRule, SimulationWorld } from './world';
import { clearGridShader, countGridShader, scanCellsLocalShader, scanBlocksPrefixShader, scanBlocksAddShader, scatterGridShader,
  globalsStage1Shader, globalsStage2Shader, integrateShader, encodeColorsShader, densityProbeShader, telemetryStatsShader, metricsProbeShader } from './webgpuKernels';

const UNIFORM_BYTES = 384;
const GLOBAL_OFFSET = 24 * 4;
const GLOBAL_BYTES = 10 * 16;
const GLOBAL_STORAGE_BYTES = 11 * 16;
const RULE_BINDINGS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const scopeMode = { all: 0, groups: 1, selected: 2, range: 3 };

export function canRunOnGpu(config: WorldConfig, rules: readonly CompiledRule[]): boolean {
  return config.computeBackend !== 'cpu' && rules.every(r => !r.spec.enabled ||
    (r.spec.language === 'dsl' && !!r.transpiledWgsl && r.params.length <= 32));
}

// The first 96 bytes mirror SimUniforms, including the integration settings
function packUniforms(world: SimulationWorld, c: WorldConfig, rule?: CompiledRule, forceDisplayOnly = false): ArrayBuffer {
  const data = new ArrayBuffer(UNIFORM_BYTES);
  const uint = new Uint32Array(data), float = new Float32Array(data);
  const { nx, ny, nz } = world.grid, { halfW, halfH, halfD } = c.bounds;
  const scope = rule?.spec.scope, display = forceDisplayOnly || rule?.spec.kind === 'color' ? 1 : 0;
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
  static initDiagnostic = '';
  lastDiagnostic = '';
  private lost = false;
  private busy = false;
  private resident?: SimulationWorld;
  private kinematicsRevision = -1;
  private metaRevision = -1;
  private readonly buffers: GPUBuffer[] = [];
  private readonly uniforms: GPUBuffer[] = [];
  private readonly staging: GPUBuffer;
  private readonly metricsBuffer: GPUBuffer;
  private readonly metricsStaging: [GPUBuffer, GPUBuffer];
  private readonly renderVisuals: GPUBuffer;
  private readonly colorUniform: GPUBuffer;
  private readonly histBins: GPUBuffer;
  private readonly cdf: GPUBuffer;
  private readonly metricsCount: GPUBuffer;
  private readonly localDensity: GPUBuffer;
  private readonly colorStatsBuffer: GPUBuffer;
  private metricsMapping: [Promise<void> | undefined, Promise<void> | undefined] = [undefined, undefined];
  private directFrame = 0;
  private readonly pos = new Float32Array(MAX_PARTICLES * 4);
  private readonly vel = new Float32Array(MAX_PARTICLES * 4);
  private readonly meta = new Uint32Array(MAX_PARTICLES);
  private readonly pipelines = new Map<string, GPUComputePipeline | null>();
  private readonly bindGroups = new WeakMap<GPUComputePipeline, Map<string, GPUBindGroup>>();
  private clearGridPipeline!: GPUComputePipeline;
  private countGridPipeline!: GPUComputePipeline;
  private scanCellsLocalPipeline!: GPUComputePipeline;
  private scanBlocksPrefixPipeline!: GPUComputePipeline;
  private scanBlocksAddPipeline!: GPUComputePipeline;
  private scatterGridPipeline!: GPUComputePipeline;
  private integratePipeline!: GPUComputePipeline;
  private globalsStage1Pipeline!: GPUComputePipeline;
  private globalsStage2Pipeline!: GPUComputePipeline;
  private encodeColorsPipeline?: GPUComputePipeline;
  private colorBindGroup?: GPUBindGroup;
  private metricsPipeline?: GPUComputePipeline;
  private metricsBindGroup?: GPUBindGroup;
  private densityPipeline?: GPUComputePipeline;
  private telemetryPipeline?: GPUComputePipeline;
  private densityBindGroup?: GPUBindGroup;
  private telemetryBindGroup?: GPUBindGroup;

  private constructor(private readonly device: GPUDevice, readonly adapterName: string, readonly isIntegratedGpu: boolean) {
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    const vtx = typeof GPUBufferUsage !== 'undefined' ? (GPUBufferUsage.VERTEX ?? 0) : 0;
    for (const binding of RULE_BINDINGS) {
      const size = binding === 6 ? MAX_CELLS * 8 : binding === 7 ? MAX_PARTICLES * 16 :
        MAX_PARTICLES * (binding === 5 ? 4 : 16);
      this.buffers[binding] = device.createBuffer({ size, usage: usage | (binding === 1 ? vtx : 0) });
    }
    this.buffers[11] = device.createBuffer({ size: GLOBAL_STORAGE_BYTES, usage });
    this.staging = device.createBuffer({ size: MAX_PARTICLES * 16 * 5,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    this.buffers[12] = device.createBuffer({ size: MAX_CELLS * 4, usage });
    this.buffers[13] = device.createBuffer({ size: 256 * 4, usage });
    this.buffers[14] = device.createBuffer({ size: MAX_PARTICLES * 8, usage });
    this.buffers[15] = device.createBuffer({ size: 256 * 12 * 16, usage });
    this.renderVisuals = device.createBuffer({ size: MAX_PARTICLES * 16, usage: usage | vtx });
    this.metricsBuffer = device.createBuffer({ size: 64, usage });
    const metricUsage = GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST;
    this.metricsStaging = [device.createBuffer({ size: 64, usage: metricUsage }), device.createBuffer({ size: 64, usage: metricUsage })];
    this.colorUniform = device.createBuffer({ size: 256, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.histBins = device.createBuffer({ size: 128 * 4, usage });
    this.cdf = device.createBuffer({ size: 128 * 4, usage });
    this.metricsCount = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.localDensity = device.createBuffer({ size: MAX_PARTICLES * 8, usage });
    this.colorStatsBuffer = device.createBuffer({ size: 1088, usage });
    device.lost?.then(() => { this.lost = true; this.resident = undefined; this.pipelines.clear(); });
  }

  getDevice(): GPUDevice { return this.device; }
  isResident(world: SimulationWorld): boolean { return !this.lost && this.resident === world; }
  isBusy(): boolean { return this.busy; }
  getRenderBuffers(): { posMass: GPUBuffer; renderVisuals: GPUBuffer } {
    return { posMass: this.buffers[1], renderVisuals: this.renderVisuals };
  }

  /** The render path never maps particle buffers. Metrics are copied only at the requested cadence. */
  async encodeStepOnly(world: SimulationWorld, onMetrics?: (values: Float32Array) => void, advanceTick = true, forceMetrics = false): Promise<boolean> {
    if (this.busy) return true;
    const revision = world.hostRevision;
    const c = world.getConfig(), rules = world.compiledRules.filter(r => r.spec.enabled);
    if (!c.count || world.hasEnabledJs || world.hasCompileFailure || !canRunOnGpu(c, rules)) return false;
    this.busy = true;
    try {
      const pipelines: GPUComputePipeline[] = [];
      for (const r of rules) {
        const pipeline = await this.pipeline(r.transpiledWgsl!);
        if (!pipeline) { this.lastDiagnostic = this.lastDiagnostic || 'WebGPU 规则编译失败 / CPU 运行'; return false; }
        pipelines.push(pipeline);
      }
      this.densityPipeline ??= await this.compile(densityProbeShader, 'densityProbe');
      this.telemetryPipeline ??= await this.compile(telemetryStatsShader, 'telemetryStats');
      this.encodeColorsPipeline ??= await this.compile(encodeColorsShader, 'encodeColors');
      // A reset during compilation invalidates the captured count and geometry
      if (world.hostRevision !== revision) return true;
      world.grid.configure(c.cellSize, c.dim, c.boundary, c.bounds);
      world.ctx.prepareGlobals(c.dim);
      this.upload(world);
      const slot = this.directFrame % 2;
      const shouldRead = forceMetrics || (advanceTick && (this.directFrame + 1) % 8 === 0);
      const needDensity = shouldRead || c.colorMode === 'density';
      const needStats = shouldRead || c.colorMode === 'speed' || c.colorMode === 'density';
      const encoder = this.device.createCommandEncoder();
      if (advanceTick) {
        this.encodeCompute(encoder, world, c, rules, pipelines, false);
        if (needDensity && !rules.some(r => r.spec.kind === 'color')) {
          const postGridUniform = this.uniform(rules.length + 1, packUniforms(world, c, undefined, true));
          this.encodeGrid(encoder, world, c, postGridUniform);
        }
      } else {
        const base = this.uniform(0, packUniforms(world, c));
        this.encodeGrid(encoder, world, c, base);
        if (rules.length > 0) {
          this.dispatch(encoder, this.globalsStage1Pipeline, base, [1, 2, 5, 15], c.count, 256);
          this.dispatch(encoder, this.globalsStage2Pipeline, base, [6, 11, 15], 256, 256);
          for (let i = 0; i < rules.length; i++) {
            const ruleUniform = this.uniform(i + 1, packUniforms(world, c, rules[i], true));
            encoder.copyBufferToBuffer(this.buffers[11], 0, ruleUniform, GLOBAL_OFFSET, GLOBAL_BYTES);
            this.dispatch(encoder, pipelines[i], ruleUniform, RULE_BINDINGS, c.count);
          }
        }
      }
      this.encodePost(encoder, world, c, this.uniforms[0], needDensity, needStats);
      if (shouldRead && !this.metricsMapping[slot]) {
        encoder.copyBufferToBuffer(this.metricsBuffer, 0, this.metricsStaging[slot], 0, 64);
      }
      this.device.queue.submit([encoder.finish()]);
      if (shouldRead && !this.metricsMapping[slot]) {
        const staging = this.metricsStaging[slot];
        const pending = staging.mapAsync(GPUMapMode.READ, 0, 64).then(() => {
          const values = new Float32Array(staging.getMappedRange(0, 64).slice(0));
          staging.unmap();
          this.metricsMapping[slot] = undefined;
          onMetrics?.(values);
        }).catch(() => { this.metricsMapping[slot] = undefined; });
        this.metricsMapping[slot] = pending;
      }
      if (advanceTick) this.directFrame++;
      if (advanceTick) { world.tick++; world.time += c.dt; }
      this.lastDiagnostic = '';
      return true;
    } catch (err) {
      const detail = (err instanceof Error ? err.message : String(err)).replace(/[\u00b7\u2022\u2219\u30fb\u2027\u3002]/g, '/').replace(/\.+$/g, '').slice(0, 140);
      this.lastDiagnostic = 'WebGPU 后处理编译或执行失败 / ' + detail;
      return false;
    } finally { this.busy = false; }
  }

  private encodeGrid(encoder: GPUCommandEncoder, world: SimulationWorld, c: WorldConfig, uniform: GPUBuffer): void {
    const cells = world.grid.nx * world.grid.ny * world.grid.nz;
    this.dispatch(encoder, this.clearGridPipeline, uniform, [6, 8, 9, 10, 12, 13], Math.max(c.count, cells, 256), 256);
    this.dispatch(encoder, this.countGridPipeline, uniform, [1, 12, 14], c.count);
    this.dispatch(encoder, this.scanCellsLocalPipeline, uniform, [6, 12, 13], cells, 256);
    this.dispatch(encoder, this.scanBlocksPrefixPipeline, uniform, [13], 256, 256);
    this.dispatch(encoder, this.scanBlocksAddPipeline, uniform, [6, 13], cells, 256);
    this.dispatch(encoder, this.scatterGridPipeline, uniform, [1, 6, 7, 14], c.count);
  }

  private encodePost(encoder: GPUCommandEncoder, world: SimulationWorld, c: WorldConfig, base: GPUBuffer, needDensity: boolean, needStats: boolean): void {
    this.densityBindGroup ??= this.device.createBindGroup({ layout: this.densityPipeline!.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: base } }, { binding: 1, resource: { buffer: this.buffers[1] } },
      { binding: 6, resource: { buffer: this.buffers[6] } }, { binding: 7, resource: { buffer: this.buffers[7] } },
      { binding: 16, resource: { buffer: this.localDensity } },
    ] });
    const colors = c.groups.slice(0, 8); const bytes = new ArrayBuffer(144); const u = new Uint32Array(bytes); const f = new Float32Array(bytes);
    u[0] = c.colorMode === 'speed' ? 1 : c.colorMode === 'density' ? 2 : c.colorMode === 'rule' ? 3 : 0; u[1] = c.count; u[2] = colors.length;
    for (let i = 0; i < 8; i++) { const hex = colors[i]?.color ?? '#ffffff'; const n = Number.parseInt(hex.slice(1), 16) || 0xffffff; f[4+i*4]=((n>>16)&255)/255; f[5+i*4]=((n>>8)&255)/255; f[6+i*4]=(n&255)/255; f[7+i*4]=1; }
    this.device.queue.writeBuffer(this.colorUniform, 0, bytes);
    this.telemetryBindGroup ??= this.device.createBindGroup({ layout: this.telemetryPipeline!.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: base } }, { binding: 2, resource: { buffer: this.buffers[2] } },
      { binding: 6, resource: { buffer: this.buffers[6] } }, { binding: 16, resource: { buffer: this.localDensity } },
      { binding: 18, resource: { buffer: this.colorUniform } }, { binding: 19, resource: { buffer: this.metricsBuffer } },
      { binding: 20, resource: { buffer: this.colorStatsBuffer } },
    ] });
    this.colorBindGroup ??= this.device.createBindGroup({ layout: this.encodeColorsPipeline!.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: this.colorUniform } }, { binding: 2, resource: { buffer: this.buffers[2] } },
      { binding: 5, resource: { buffer: this.buffers[5] } }, { binding: 10, resource: { buffer: this.buffers[10] } },
      { binding: 16, resource: { buffer: this.localDensity } }, { binding: 17, resource: { buffer: this.renderVisuals } },
      { binding: 20, resource: { buffer: this.colorStatsBuffer } },
    ] });
    if (needDensity) {
      const pass = encoder.beginComputePass(); pass.setPipeline(this.densityPipeline!); pass.setBindGroup(0, this.densityBindGroup); pass.dispatchWorkgroups(Math.ceil(c.count/64)); pass.end();
    }
    if (needStats) {
      const pass = encoder.beginComputePass(); pass.setPipeline(this.telemetryPipeline!); pass.setBindGroup(0, this.telemetryBindGroup); pass.dispatchWorkgroups(1); pass.end();
    }
    const pass = encoder.beginComputePass(); pass.setPipeline(this.encodeColorsPipeline!); pass.setBindGroup(0, this.colorBindGroup); pass.dispatchWorkgroups(Math.ceil(c.count/64)); pass.end();
  }
  async stepDirect(world: SimulationWorld, onMetrics?: (values: Float32Array) => void): Promise<boolean> {
    return this.encodeStepOnly(world, onMetrics);
  }

  /** Transfers the live GPU state to the host only for selection, export, or backend switches. */
  async syncToHost(world: SimulationWorld): Promise<void> {
    if (!this.isResident(world)) return;
    while (this.busy) await new Promise<void>(resolve => setTimeout(resolve, 0));
    // A pending reset or CPU step supersedes the previous resident buffers
    if (!this.isResident(world) || this.kinematicsRevision !== world.hostRevision) return;
    this.busy = true;
    try {
      const size = world.store.count * 16;
      const encoder = this.device.createCommandEncoder();
      [1, 2, 3, 10].forEach((binding, i) => encoder.copyBufferToBuffer(this.buffers[binding], 0, this.staging, size * i, size));
      encoder.copyBufferToBuffer(this.renderVisuals, 0, this.staging, size * 4, size);
      this.device.queue.submit([encoder.finish()]);
      await this.staging.mapAsync(GPUMapMode.READ, 0, size * 5);
      try {
        if (this.kinematicsRevision !== world.hostRevision) return;
        const data = new Float32Array(this.staging.getMappedRange(0, size * 5).slice(0));
        const { tick, time } = world;
        const metaCurrent = this.metaRevision === world.hostMetaRevision;
        world.commitGpuFrame(data, true);
        world.tick = tick;
        world.time = time;
        this.kinematicsRevision = world.hostRevision;
        // Readback does not include pending host selection or group edits
        if (metaCurrent) this.metaRevision = world.hostMetaRevision;
      } finally { this.staging.unmap(); }
    } finally { this.busy = false; }
  }

  static async tryCreate(): Promise<WebGpuAccelerator | null> {
    WebGpuAccelerator.initDiagnostic = '';
    let device: GPUDevice | undefined;
    try {
      if (typeof navigator === 'undefined' || !('gpu' in navigator) || !navigator.gpu) return null;
      const adapter = (await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })) ?? (await navigator.gpu.requestAdapter());
      if (!adapter) { WebGpuAccelerator.initDiagnostic = '未检出可用 WebGPU 适配器 / CPU 运行'; return null; }
      if (adapter.limits?.maxStorageBuffersPerShaderStage < 10) { WebGpuAccelerator.initDiagnostic = 'WebGPU 存储缓冲上限不足 / CPU 运行'; return null; }
      device = await adapter.requestDevice({ requiredLimits: { maxStorageBuffersPerShaderStage: 10 } });
      const legacy = adapter as GPUAdapter & { requestAdapterInfo?: () => Promise<GPUAdapterInfo>; isFallbackAdapter?: boolean };
      const info = adapter.info ?? await legacy.requestAdapterInfo?.().catch(() => undefined);
      const name = (info?.description || info?.device || [info?.vendor, info?.architecture].filter(Boolean).join(' '))
        .replace(/[\u00b7\u2022\u2219\u30fb\u2027\u3002]/g, '/').trim().replace(/\.+$/g, '').trim();
      const identity = [name, info?.vendor, info?.description].join(' ');
      const integrated = (/\b(intel|uhd|iris|hd graphics)\b/i.test(identity) && !/\barc\b/i.test(identity)) ||
        (/radeon\(tm\)\s+graphics|\b(vega|610m|660m|680m|740m|760m|780m|880m|890m)\b/i.test(identity) && !/\brx\s*\d{3,4}\b/i.test(identity)) ||
        legacy.isFallbackAdapter === true || /swiftshader|warp|basic render/i.test(identity);
      const gpu = new WebGpuAccelerator(device, name, integrated);
      [gpu.clearGridPipeline, gpu.countGridPipeline, gpu.scanCellsLocalPipeline, gpu.scanBlocksPrefixPipeline, gpu.scanBlocksAddPipeline,
        gpu.scatterGridPipeline, gpu.integratePipeline, gpu.globalsStage1Pipeline, gpu.globalsStage2Pipeline] =
        await Promise.all([clearGridShader, countGridShader, scanCellsLocalShader, scanBlocksPrefixShader, scanBlocksAddShader,
          scatterGridShader, integrateShader, globalsStage1Shader, globalsStage2Shader].map((code, i) => gpu.compile(code, ['clearGrid', 'countGrid', 'scanCellsLocal', 'scanBlocksPrefix', 'scanBlocksAdd', 'scatterGrid', 'integrate', 'globalsStage1', 'globalsStage2'][i])));
      if (gpu.lost) return null;
      return gpu;
    } catch (err) {
      const detail = (err instanceof Error ? err.message : String(err)).replace(/[\u00b7\u2022\u2219\u30fb\u2027\u3002]/g, '/').replace(/\.+$/g, '').slice(0, 140);
      WebGpuAccelerator.initDiagnostic = 'WebGPU 初始化失败 / ' + detail;
      device?.destroy?.();
      return null;
    }
  }

  private async compile(code: string, label = 'shader'): Promise<GPUComputePipeline> {
    const module = this.device.createShaderModule({ code });
    const info = await module.getCompilationInfo?.();
    const errMsg = info?.messages.find(m => m.type === 'error');
    if (errMsg) throw new Error('[' + label + ' L' + errMsg.lineNum + '] ' + errMsg.message);
    const descriptor: GPUComputePipelineDescriptor = { layout: 'auto', compute: { module, entryPoint: 'main' } };
    return this.device.createComputePipelineAsync?.(descriptor) ?? this.device.createComputePipeline(descriptor);
  }

  private async pipeline(code: string): Promise<GPUComputePipeline | null> {
    if (this.pipelines.has(code)) return this.pipelines.get(code)!;
    let result: GPUComputePipeline | null;
    try { result = await this.compile(code, 'rule'); } catch (err) { this.lastDiagnostic = (err instanceof Error ? err.message : String(err)).replace(/[\u00b7\u2022\u2219\u30fb\u2027\u3002]/g, '/').replace(/\\.+$/g, '').slice(0, 140); result = null; }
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
    const dirtyKinematics = this.resident !== world || this.kinematicsRevision !== world.hostRevision;
    const dirtyMeta = this.resident !== world || this.metaRevision !== world.hostMetaRevision;
    const s = world.store, q = this.device.queue;
    if (dirtyKinematics) {
      for (let i = 0; i < s.count; i++) {
        const at = i * 4;
        this.pos[at] = s.posX[i]; this.pos[at + 1] = s.posY[i]; this.pos[at + 2] = s.posZ[i]; this.pos[at + 3] = s.mass[i];
        this.vel[at] = s.velX[i]; this.vel[at + 1] = s.velY[i]; this.vel[at + 2] = s.velZ[i];
      }
      q.writeBuffer(this.buffers[1], 0, this.pos.subarray(0, s.count * 4));
      q.writeBuffer(this.buffers[2], 0, this.vel.subarray(0, s.count * 4));
      q.writeBuffer(this.buffers[3], 0, s.mem.subarray(0, s.count * 4));
    }
    if (dirtyMeta) {
      for (let i = 0; i < s.count; i++) this.meta[i] = s.group[i] | (s.selected[i] << 8);
      q.writeBuffer(this.buffers[5], 0, this.meta.subarray(0, s.count));
    }
    this.resident = world;
    this.kinematicsRevision = world.hostRevision;
    this.metaRevision = world.hostMetaRevision;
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
    bindings: number[], count: number, workgroupSize = 64): void {
    const entries = [0, ...bindings].map(binding => ({
      binding, resource: { buffer: binding === 0 ? uniform : this.buffers[binding] },
    }));
    const slot = this.uniforms.indexOf(uniform);
    const key = `${slot}:${bindings.join(',')}`;
    let groups = this.bindGroups.get(pipeline);
    if (!groups) { groups = new Map(); this.bindGroups.set(pipeline, groups); }
    let group = groups.get(key);
    if (!group) {
      group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
      groups.set(key, group);
    }
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(count / workgroupSize));
    pass.end();
  }

  private encodeCompute(encoder: GPUCommandEncoder, world: SimulationWorld, c: WorldConfig, rules: CompiledRule[], pipelines: GPUComputePipeline[], preserveVisuals = false): void {
    const { nx, ny, nz } = world.grid;
    const size = c.count * 16;
    const base = this.uniform(0, packUniforms(world, c));
    const uniforms = rules.map((r, i) => this.uniform(i + 1, packUniforms(world, c, r)));
    const grid = (uniform: GPUBuffer, displayOnly: boolean) => {
      const cells = nx * ny * nz;
      this.dispatch(encoder, this.clearGridPipeline, uniform, [6, 8, 9, 10, 12, 13], Math.max(c.count, cells, 256), 256);
      this.dispatch(encoder, this.countGridPipeline, uniform, [1, 12, 14], c.count);
      this.dispatch(encoder, this.scanCellsLocalPipeline, uniform, [6, 12, 13], cells, 256);
      this.dispatch(encoder, this.scanBlocksPrefixPipeline, uniform, [13], 256, 256);
      this.dispatch(encoder, this.scanBlocksAddPipeline, uniform, [6, 13], cells, 256);
      this.dispatch(encoder, this.scatterGridPipeline, uniform, [1, 6, 7, 14], c.count);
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
      if (preserveVisuals) encoder.copyBufferToBuffer(this.buffers[10], 0, this.staging, 4 * size, size);
      grid(uniforms[color], true);
      this.dispatch(encoder, this.globalsStage1Pipeline, base, [1, 2, 5, 15], c.count, 256);
      this.dispatch(encoder, this.globalsStage2Pipeline, base, [6, 11, 15], 256, 256);
      for (let i = color; i < rules.length; i++) {
        if (rules[i].spec.kind !== 'color') continue;
        encoder.copyBufferToBuffer(this.buffers[11], 0, uniforms[i], GLOBAL_OFFSET, GLOBAL_BYTES);
        this.dispatch(encoder, pipelines[i], uniforms[i], RULE_BINDINGS, c.count);
      }
    }
  }

  private async encodeColors(encoder: GPUCommandEncoder, world: SimulationWorld, c: WorldConfig): Promise<void> {
    if (!this.encodeColorsPipeline) this.encodeColorsPipeline = await this.compile(encodeColorsShader);
    const mode = c.colorMode === 'speed' ? 1 : c.colorMode === 'density' ? 2 : c.colorMode === 'rule' ? 3 : 0;
    const bytes = new ArrayBuffer(256);
    const uint = new Uint32Array(bytes), f = new Float32Array(bytes);
    uint[0] = mode; uint[1] = c.count; f[2] = 0; f[3] = 1; f[4] = 0; f[5] = 1;
    const colors = c.groups.slice(0, 8);
    for (let i = 0; i < 8; i++) {
      const hex = colors[i]?.color ?? '#ffffff';
      const n = Number.parseInt(hex.slice(1), 16) || 0xffffff;
      f[6 + i * 4] = ((n >> 16) & 255) / 255; f[7 + i * 4] = ((n >> 8) & 255) / 255; f[8 + i * 4] = (n & 255) / 255; f[9 + i * 4] = 1;
    }
    this.device.queue.writeBuffer(this.colorUniform, 0, bytes);
    const group = this.colorBindGroup ??= this.device.createBindGroup({ layout: this.encodeColorsPipeline!.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: this.colorUniform } }, { binding: 1, resource: { buffer: this.buffers[1] } },
      { binding: 2, resource: { buffer: this.buffers[2] } }, { binding: 5, resource: { buffer: this.buffers[5] } },
      { binding: 10, resource: { buffer: this.buffers[10] } }, { binding: 17, resource: { buffer: this.renderVisuals } },
    ] });
    const pass = encoder.beginComputePass(); pass.setPipeline(this.encodeColorsPipeline!); pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(c.count / 64)); pass.end();
  }

  private async encodeMetrics(encoder: GPUCommandEncoder, c: WorldConfig): Promise<void> {
    if (!this.metricsPipeline) this.metricsPipeline = await this.compile(metricsProbeShader);
    const count = new Uint32Array(4); count[0] = c.count; this.device.queue.writeBuffer(this.metricsCount, 0, count);
    this.device.queue.writeBuffer(this.histBins, 0, new Uint32Array(128));
    const group = this.metricsBindGroup ??= this.device.createBindGroup({ layout: this.metricsPipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: this.buffers[1] } }, { binding: 1, resource: { buffer: this.buffers[2] } },
      { binding: 2, resource: { buffer: this.buffers[6] } }, { binding: 3, resource: { buffer: this.histBins } },
      { binding: 4, resource: { buffer: this.cdf } }, { binding: 5, resource: { buffer: this.metricsBuffer } },
      { binding: 6, resource: { buffer: this.metricsCount } },
    ] });
    const pass = encoder.beginComputePass(); pass.setPipeline(this.metricsPipeline); pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(c.count / 128)); pass.end();
  }

  private encode(world: SimulationWorld, c: WorldConfig, rules: CompiledRule[], pipelines: GPUComputePipeline[]): number {
    const encoder = this.device.createCommandEncoder();
    this.encodeCompute(encoder, world, c, rules, pipelines, true);
    [1, 2, 3, 10].forEach((binding, i) => {
      encoder.copyBufferToBuffer(this.buffers[binding], 0, this.staging, c.count * 16 * i, c.count * 16);
    });
    this.device.queue.submit([encoder.finish()]);
    return c.count * 16 * (rules.some(r => r.spec.kind === 'color') ? 5 : 4);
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
      const bytes = this.encode(world, c, rules, pipelines);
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
        this.kinematicsRevision = world.hostRevision;
        this.metaRevision = world.hostMetaRevision;
      } finally { this.staging.unmap(); }
      return true;
    } catch {
      this.resident = undefined;
      world.stepFallback('WebGPU 计算异常 / CPU 运行');
      return false;
    } finally { this.busy = false; }
  }
}







