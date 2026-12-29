import { ParticleStore } from './particleStore';
import { SpatialHashGrid } from './spatialGrid';
import { DEFAULT_BACKEND_OPTIONS, DEFAULT_GROUPS, type FrameSnapshot, type RuleParamSpec, type RuleSpec, type WorldConfig } from './types';
import { validGroups } from './groups';
import { VecPool } from './vecPool';
import { computeEmergenceMetrics, encodeInstanceColors } from './metrics';
import { createDefaultCompilerRegistry, RuleCompilerRegistry } from '../rules/registry';
import { ParticleCursor, RuleContext } from '../rules/types';
import type { ExecutableRuleFn, ParamFn } from '../rules/types';
import { conciseDiagnostic, assertParam } from '../rules/jsCompiler';

export const DEFAULT_WORLD_CONFIG: Readonly<WorldConfig> = Object.freeze({
  ...DEFAULT_BACKEND_OPTIONS,
  dim: 2, count: 1800, seed: 42, bounds: Object.freeze({ halfW: 320, halfH: 220, halfD: 220 }),
  boundary: 'wrap', dt: 1 / 60, damping: 0.04, maxSpeed: 180, initialSpeed: 28, cellSize: 45, colorMode: 'group',
  groups: DEFAULT_GROUPS, spawnLayout: 'random', ticksPerSecond: 60,
});
export interface CompiledRule {
  spec: RuleSpec;
  params: RuleParamSpec[];
  transpiledWgsl?: string;
}
interface ActiveRule extends CompiledRule {
  execute: ExecutableRuleFn;
  lookup: ParamFn;
  failed: boolean;
}
const finite = (n: number) => Number.isFinite(n) ? n : 0;

export function configChanges(old: WorldConfig, next: WorldConfig) {
  const boundsChanged = (['halfW', 'halfH', 'halfD'] as const).some(k => old.bounds[k] !== next.bounds[k]);
  const geometry = next.dim !== old.dim || boundsChanged;
  return {
    rebuild: next.count !== old.count || next.seed !== old.seed || next.spawnLayout !== old.spawnLayout ||
      (next.spawnLayout === 'grid' && geometry),
    constrain: boundsChanged || next.boundary !== old.boundary,
    spatial: geometry || next.boundary !== old.boundary,
  };
}

export class SimulationWorld {
  readonly store = new ParticleStore();
  readonly grid = new SpatialHashGrid();
  readonly vecPool = new VecPool();
  readonly cursor = new ParticleCursor(this.store, this.vecPool);
  readonly ctx = new RuleContext(this.store, this.grid, this.vecPool);
  private readonly motionR = new Float32Array(this.store.capacity);
  private readonly motionG = new Float32Array(this.store.capacity);
  private readonly motionB = new Float32Array(this.store.capacity);
  private readonly motionColor = new Uint8Array(this.store.capacity);
  private readonly motionScale = new Float32Array(this.store.capacity).fill(1);
  // Host writes invalidate the resident GPU copy, not the shader cache
  private kinematicsRev = 0;
  private metaRev = 0;
  private gpuFrame = false;
  private fallbackNote?: string;
  get hostRevision(): number { return this.kinematicsRev; }
  get hostMetaRevision(): number { return this.metaRev; }
  get compiledRules(): readonly CompiledRule[] { return this.compiled; }
  get hasEnabledJs(): boolean { return this.rules.some(r => r.enabled && r.language === 'js'); }
  get hasCompileFailure(): boolean { return this.rules.some(r => r.enabled && Object.hasOwn(this.diagnostics, r.id)); }
  private invalidateFrame(): void { this.gpuFrame = false; this.fallbackNote = undefined; }
  tick = 0;
  time = 0;
  private config: WorldConfig;
  private rules: RuleSpec[] = [];
  private compiled: ActiveRule[] = [];
  private diagnostics: Record<string, string> = {};
  private paramSpecs: Record<string, RuleParamSpec[]> = {};

  constructor(partial: Partial<WorldConfig> = {}, private readonly registry: RuleCompilerRegistry = createDefaultCompilerRegistry()) {
    this.config = { ...DEFAULT_WORLD_CONFIG, bounds: { ...DEFAULT_WORLD_CONFIG.bounds }, groups: DEFAULT_GROUPS.map(g => ({ ...g })) };
    this.setConfig(partial);
    this.reset();
  }
  getConfig(): WorldConfig { return { ...this.config, bounds: { ...this.config.bounds }, groups: this.config.groups.map(g => ({ ...g })) }; }
  setConfig(partial: Partial<WorldConfig>): void {
    const old = this.config;
    const next: WorldConfig = { ...old, ...partial, bounds: Object.freeze({ ...old.bounds, ...partial.bounds }), groups: (partial.groups ?? old.groups).map(g => ({ ...g })) };
    next.computeBackend ??= DEFAULT_BACKEND_OPTIONS.computeBackend;
    next.renderStyle ??= DEFAULT_BACKEND_OPTIONS.renderStyle;
    if (!['cpu', 'auto', 'webgpu'].includes(next.computeBackend) || !['solid', 'glow'].includes(next.renderStyle)) {
      throw new RangeError('计算后端或渲染样式无效');
    }
    if (next.dim !== 2 && next.dim !== 3) throw new RangeError('空间维度必须为 2 或 3');
    if (!Number.isInteger(next.count) || next.count < 0 || next.count > this.store.capacity) throw new RangeError('粒子数量超出容量范围');
    if (!Number.isFinite(next.seed)) throw new RangeError('种子必须是有限数');
    for (const value of [next.dt, next.cellSize, next.bounds.halfW, next.bounds.halfH]) {
      if (!Number.isFinite(value) || value <= 0) throw new RangeError('时间步长 / 网格尺寸 / 有效边界须为正数');
    }
    for (const value of [next.bounds.halfD, next.damping, next.maxSpeed, next.initialSpeed]) {
      if (!Number.isFinite(value) || value < 0) throw new RangeError('深度 / 阻尼 / 速率须为非负有限数');
    }
    if (next.dim === 3 && next.bounds.halfD === 0) throw new RangeError('3D 深度须为正数');
    if (!['wrap', 'bounce'].includes(next.boundary) || !['group', 'speed', 'density', 'rule'].includes(next.colorMode)) throw new RangeError('边界模式或着色模式无效');
    if (!validGroups(next.groups)) throw new RangeError('分组配置无效');
    if (!['random', 'grid', 'dam'].includes(next.spawnLayout)) throw new RangeError('初始布局无效');
    if (!Number.isFinite(next.ticksPerSecond) || next.ticksPerSecond < 1 || next.ticksPerSecond > 120) throw new RangeError('演化步频须为 1 到 120');
    this.config = next;
    this.invalidateFrame();
    const { rebuild, constrain } = configChanges(old, next);
    if (rebuild) return this.reset();
    if (next.dim !== old.dim) {
      if (next.dim === 2) this.store.enforce2D();
      else this.store.unflattenZIfFlat(next.bounds.halfD, next.seed);
      this.kinematicsRev++;
    }
    if (partial.groups && (next.groups.length !== old.groups.length ||
        next.groups.some((group, i) => group.ratio !== old.groups[i].ratio))) {
      this.store.assignGroups(next.groups, next.seed);
      this.metaRev++;
    }
    if (constrain) { this.constrain(); this.kinematicsRev++; }
  }
  reset(): void {
    this.invalidateFrame(); this.kinematicsRev++; this.metaRev++;
    const c = this.config;
    this.store.resetSeeded(c.count, c.seed, c.dim, c.bounds, c.initialSpeed, c.groups, c.spawnLayout);
    this.motionColor.fill(0); this.motionScale.fill(1);
    this.tick = 0; this.time = 0;
    // An explicit reset re-enables runtime-faulted rules for a fresh attempt.
    for (const rule of this.compiled) { rule.failed = false; delete this.diagnostics[rule.spec.id]; }
  }
  setRules(rules: RuleSpec[]): void {
    this.invalidateFrame();
    const previous = new Map(this.rules.map(r => [r.id, r.paramValues]));
    this.compiled = []; this.diagnostics = {}; this.paramSpecs = {};
    this.rules = rules.map(input => ({ ...input, scope: { ...input.scope }, paramValues: {
      ...previous.get(input.id), ...input.paramValues,
    } }));
    for (const spec of this.rules) {
      const result = this.registry.compile(spec.language, spec.code);
      Object.defineProperty(this.paramSpecs, spec.id, { value: result.params, enumerable: true, configurable: true });
      if (!result.ok || !result.execute) { this.recordDiagnostic(spec.id, result.error ?? '[COMPILE ERROR] 缺少可执行规则'); continue; }
      for (const param of result.params) {
        if (!Object.hasOwn(spec.paramValues, param.key) || !Number.isFinite(spec.paramValues[param.key])) {
          Object.defineProperty(spec.paramValues, param.key, { value: param.defaultValue, writable: true, enumerable: true, configurable: true });
        }
      }
      const lookup: ParamFn = (key, def, min, max, step) => {
        assertParam(key, def, min, max, step);
        return Object.hasOwn(spec.paramValues, key) && Number.isFinite(spec.paramValues[key]) ? spec.paramValues[key] : def;
      };
      this.compiled.push({ spec, params: result.params, transpiledWgsl: result.transpiledWgsl, execute: result.execute, lookup, failed: false });
    }
  }
  private recordDiagnostic(id: string, message: string): void {
    Object.defineProperty(this.diagnostics, id, { value: message, enumerable: true, configurable: true, writable: true });
  }
  getRuleDiagnostics(): Record<string, string> { return { ...this.diagnostics }; }
  getCompiledParamSpecs(): Record<string, RuleParamSpec[]> {
    return Object.fromEntries(Object.entries(this.paramSpecs).map(([id, specs]) => [id, specs.map(s => ({ ...s }))]));
  }
  updateRuleParams(ruleId: string, values: Record<string, number>): void {
    this.invalidateFrame();
    const rule = this.rules.find(r => r.id === ruleId);
    if (!rule) return;
    for (const [key, value] of Object.entries(values)) {
      if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) && Number.isFinite(value)) {
        Object.defineProperty(rule.paramValues, key, { value, writable: true, enumerable: true, configurable: true });
      }
    }
  }
  setSelection(ids: number[], additive = false): void {
    this.invalidateFrame(); this.metaRev++;
    if (!additive) this.store.selected.fill(0);
    for (const id of ids) if (Number.isInteger(id) && id >= 0 && id < this.store.count) this.store.selected[id] = 1;
  }
  clearSelection(): void { this.setSelection([]); }
  step(substeps = 1): void {
    if (!Number.isInteger(substeps) || substeps < 0) throw new RangeError('子步数须为非负整数');
    const s = this.store, c = this.config;
    if (substeps > 0) { this.invalidateFrame(); this.kinematicsRev++; }
    for (let step = 0; step < substeps; step++) {
      s.hasCustomColor.fill(0, 0, s.count); s.scale.fill(1, 0, s.count);
      this.grid.build(s, c.cellSize, c.dim, c.boundary, c.bounds);
      this.ctx.prepareGlobals(c.dim);
      s.clearAccumulators();
      for (const rule of this.compiled) {
        if (!rule.spec.enabled || rule.failed || rule.spec.kind === 'color') continue;
        s.nextMem.set(s.mem.subarray(0, s.count * 4));
        this.evaluateRule(rule, false);
        s.mem.set(s.nextMem.subarray(0, s.count * 4));
      }
      this.saveMotionVisuals();
      const damping = Math.max(0, 1 - c.damping * c.dt);
      for (let id = 0; id < s.count; id++) {
        let x = finite((s.velX[id] + s.accX[id] * c.dt + s.dvX[id]) * damping);
        let y = finite((s.velY[id] + s.accY[id] * c.dt + s.dvY[id]) * damping);
        let z = c.dim === 3 ? finite((s.velZ[id] + s.accZ[id] * c.dt + s.dvZ[id]) * damping) : 0;
        const speed = Math.hypot(x, y, z);
        if (speed > c.maxSpeed) { const scale = c.maxSpeed / speed; x *= scale; y *= scale; z *= scale; }
        this.axis(s.posX, s.velX, id, finite(s.posX[id]) + x * c.dt, x, c.bounds.halfW);
        this.axis(s.posY, s.velY, id, finite(s.posY[id]) + y * c.dt, y, c.bounds.halfH);
        if (c.dim === 3) this.axis(s.posZ, s.velZ, id, finite(s.posZ[id]) + z * c.dt, z, c.bounds.halfD);
      }
      if (c.dim === 2) s.enforce2D();
      this.tick++; this.time += c.dt;
    }
  }
  private evaluateRule(rule: ActiveRule, displayOnly: boolean): void {
    const s = this.store, c = this.config, scope = rule.spec.scope;
    for (let id = 0; id < s.count; id++) {
      if (scope.mode === 'groups' && ((1 << s.group[id]) & scope.groupsMask) === 0) continue;
      if (scope.mode === 'selected' && s.selected[id] !== 1) continue;
      if (scope.mode === 'range' && (id < scope.rangeStart || id > scope.rangeEnd)) continue;
      this.vecPool.reset(); this.cursor.bind(id, c.dim, displayOnly); this.ctx.bind(id, c, this.tick, this.time);
      try { rule.execute(this.cursor, this.ctx, rule.lookup); }
      catch (error) {
        rule.failed = true; this.recordDiagnostic(rule.spec.id, '[运行错误] ' + conciseDiagnostic(error)); break;
      }
    }
  }
  private saveMotionVisuals(): void {
    const s = this.store;
    this.motionR.set(s.customR.subarray(0, s.count)); this.motionG.set(s.customG.subarray(0, s.count));
    this.motionB.set(s.customB.subarray(0, s.count)); this.motionColor.set(s.hasCustomColor.subarray(0, s.count));
    this.motionScale.set(s.scale.subarray(0, s.count));
  }
  /** Commit only after every pass and the complete readback succeeded */
  commitGpuFrame(data: Float32Array, hasColorPass: boolean): void {
    const s = this.store, stride = s.count * 4;
    if (data.length < stride * (hasColorPass ? 5 : 4)) throw new Error('计算结果缓冲区不完整');
    s.mem.set(data.subarray(2 * stride, 3 * stride));
    s.nextMem.set(s.mem.subarray(0, stride));
    const readVisuals = (offset: number) => {
      for (let i = 0; i < s.count; i++, offset += 4) {
        const custom = data[offset] >= 0;
        s.hasCustomColor[i] = custom ? 1 : 0;
        s.customR[i] = custom ? data[offset] : 0;
        s.customG[i] = data[offset + 1]; s.customB[i] = data[offset + 2];
        s.scale[i] = data[offset + 3];
      }
    };
    for (let i = 0; i < s.count; i++) {
      const at = i * 4, v = stride + at;
      s.posX[i] = data[at]; s.posY[i] = data[at + 1]; s.posZ[i] = data[at + 2];
      s.velX[i] = data[v]; s.velY[i] = data[v + 1]; s.velZ[i] = data[v + 2];
    }
    if (this.config.dim === 2) s.enforce2D();
    readVisuals((hasColorPass ? 4 : 3) * stride);
    this.saveMotionVisuals();
    if (hasColorPass) readVisuals(3 * stride);
    this.tick++; this.time += this.config.dt;
    this.gpuFrame = true;
    this.kinematicsRev++; this.metaRev++;
  }
  stepFallback(note: string, steps = 1): void { this.step(steps); this.fallbackNote = note; }
  private cpuNote(): string {
    if (this.config.computeBackend === 'cpu') return '手动指定 CPU 线程';
    if (this.hasEnabledJs) return '含 JS 规则 / 自动切换 CPU';
    if (this.hasCompileFailure) return '规则编译未通过 / CPU 运行';
    return this.fallbackNote ?? (typeof navigator !== 'undefined' && navigator.gpu
      ? '当前快照由 CPU 生成' : '环境未启用 WebGPU / CPU 运行');
  }
  private evaluateColorRules(): void {
    const s = this.store;
    s.customR.set(this.motionR.subarray(0, s.count)); s.customG.set(this.motionG.subarray(0, s.count));
    s.customB.set(this.motionB.subarray(0, s.count)); s.hasCustomColor.set(this.motionColor.subarray(0, s.count));
    s.scale.set(this.motionScale.subarray(0, s.count));
    this.ctx.prepareGlobals(this.config.dim);
    for (const rule of this.compiled) {
      if (rule.spec.enabled && !rule.failed && rule.spec.kind === 'color') this.evaluateRule(rule, true);
    }
  }
  private axis(pos: Float32Array, vel: Float32Array, id: number, position: number, velocity: number, half: number): void {
    position = finite(position); velocity = finite(velocity);
    const width = half * 2;
    if (position < -half || position > half) {
      const section = Math.floor((position + half) / width);
      const offset = ((position + half) % width + width) % width;
      if (this.config.boundary === 'wrap') position = offset - half;
      else {
        const odd = Math.abs(section % 2) === 1;
        position = odd ? half - offset : offset - half;
        velocity *= (odd ? -1 : 1) * Math.pow(0.9, Math.abs(section));
      }
    }
    pos[id] = Number.isFinite(Math.fround(position)) ? position : 0;
    vel[id] = Number.isFinite(Math.fround(velocity)) ? velocity : 0;
  }
  private constrain(): void {
    const s = this.store, b = this.config.bounds;
    for (let id = 0; id < s.count; id++) {
      this.axis(s.posX, s.velX, id, s.posX[id], s.velX[id], b.halfW);
      this.axis(s.posY, s.velY, id, s.posY[id], s.velY[id], b.halfH);
      if (this.config.dim === 3) this.axis(s.posZ, s.velZ, id, s.posZ[id], s.velZ[id], b.halfD);
    }
    if (this.config.dim === 2) s.enforce2D();
  }
  buildSnapshot(fps = 60): FrameSnapshot {
    const s = this.store, c = this.config;
    // Physics integration invalidates the pre-step grid, so rebuild for telemetry.
    this.grid.build(s, c.cellSize, c.dim, c.boundary, c.bounds);
    const metrics = computeEmergenceMetrics(s, this.grid, 60);
    const positions = new Float32Array(s.count * 3), colors = new Float32Array(s.count * 3);
    let selectedCount = 0;
    for (let id = 0; id < s.count; id++) {
      positions[id * 3] = s.posX[id]; positions[id * 3 + 1] = s.posY[id]; positions[id * 3 + 2] = c.dim === 3 ? s.posZ[id] : 0;
      if (s.selected[id] === 1) selectedCount++;
    }
    if (!this.gpuFrame) this.evaluateColorRules();
    const colorBounds = encodeInstanceColors(s, c.colorMode, colors, c.groups);
    return { activeBackend: this.gpuFrame ? 'webgpu' : 'cpu',
      backendNote: this.gpuFrame ? 'WebGPU 计算着色器加速中' : this.cpuNote(),
      tick: this.tick, dim: c.dim, count: s.count, bounds: { ...c.bounds }, selectedCount,
      positions, colors, scales: s.scale.slice(0, s.count), colorBounds, metrics, diagnostics: this.getRuleDiagnostics(), fps: finite(fps) };
  }
}


