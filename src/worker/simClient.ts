import type { Dimension, FrameSnapshot, RuleParamSpec, RuleSpec, WorldConfig } from '../engine/types';
import { DEFAULT_WORLD_CONFIG, SimulationWorld } from '../engine/world';
import type { PresetDefinition } from '../presets/presets';
import { conciseDiagnostic } from '../rules/jsCompiler';
import type { MainToWorkerMsg, WorkerToMainMsg } from './protocol';
import { WebGpuAccelerator } from '../engine/webgpuEngine';

export function findParticlesInScreenRect(
  positions: Float32Array, count: number, dim: Dimension,
  projectToScreen: (x: number, y: number, z: number) => { sx: number; sy: number; visible: boolean },
  rect: { minX: number; minY: number; maxX: number; maxY: number },
): number[] {
  if (!Object.values(rect).every(Number.isFinite) || !Number.isFinite(count)) return [];
  const minX = Math.min(rect.minX, rect.maxX), maxX = Math.max(rect.minX, rect.maxX);
  const minY = Math.min(rect.minY, rect.maxY), maxY = Math.max(rect.minY, rect.maxY);
  if (minX === maxX || minY === maxY) return [];
  const ids: number[] = [];
  const length = Math.min(Math.max(0, Math.floor(count)), Math.floor(positions.length / 3));
  for (let id = 0; id < length; id++) {
    const { sx, sy, visible } = projectToScreen(positions[id * 3], positions[id * 3 + 1], dim === 2 ? 0 : positions[id * 3 + 2]);
    if (visible && Number.isFinite(sx) && Number.isFinite(sy) && sx >= minX && sx <= maxX && sy >= minY && sy <= maxY) ids.push(id);
  }
  return ids;
}

export type SimClientStateListener = (payload: {
  snapshot: FrameSnapshot; paramSpecs: Record<string, RuleParamSpec[]>; config: WorldConfig;
  playing: boolean; rules: RuleSpec[]; gpu: WebGpuAccelerator | null;
}) => void;

const TIMEOUT = 800;
const TIMEOUT_DIAGNOSTIC = '[TIMEOUT] 规则执行超时 / 已自动重启工作线程并停用该规则';
const copyRules = (rules: RuleSpec[]): RuleSpec[] => rules.map(r => ({ ...r, scope: { ...r.scope }, paramValues: { ...r.paramValues } }));

function sameRule(a: RuleSpec | undefined, b: RuleSpec): boolean {
  return !!a && a.id === b.id && a.name === b.name && a.enabled === b.enabled && a.language === b.language && (a.kind ?? 'motion') === (b.kind ?? 'motion') && a.code === b.code &&
    a.scope.mode === b.scope.mode && a.scope.groupsMask === b.scope.groupsMask &&
    a.scope.rangeStart === b.scope.rangeStart && a.scope.rangeEnd === b.scope.rangeEnd &&
    Object.keys(a.paramValues).length === Object.keys(b.paramValues).length &&
    Object.entries(a.paramValues).every(([key, value]) => Object.hasOwn(b.paramValues, key) && Object.is(value, b.paramValues[key]));
}

export class SimClient {
  private config: WorldConfig;
  private rules: RuleSpec[] = [];
  private playing = false;
  private lastSnapshot: FrameSnapshot | null = null;
  private paramSpecs: Record<string, RuleParamSpec[]> = {};
  private listeners = new Set<SimClientStateListener>();
  private worker: Worker | null = null;
  private world: SimulationWorld | null = null;
  private disposed = false;
  private watchdog: ReturnType<typeof setTimeout> | undefined;
  private frameTimer: ReturnType<typeof setTimeout> | undefined;
  private lastMessageAt = 0;
  private pendingResponses = new Set<'snapshot' | 'rulesMeta'>();
  private get watchdogTimeout(): number {
    // Shader compilation and dense, full-resolution telemetry can exceed the small JS watchdog
    const gpu = this.config.computeBackend !== 'cpu' && typeof navigator !== 'undefined' && navigator.gpu &&
      !this.rules.some(rule => rule.enabled && rule.language === 'js');
    const budget = Math.max(gpu ? 10000 : TIMEOUT, TIMEOUT * (this.config.count / 8192) ** 2);
    return this.playing ? Math.max(budget, this.intervalMs() * 2 + 200) : budget;
  }
  private get awaitingResponse(): boolean { return this.pendingResponses.size > 0; }
  private ruleEditOrder: string[] = [];
  private recoveryDiagnostics: Record<string, string> = {};
  private selection = new Set<number>();
  private fps = 0;
  private lastFrame: number | undefined;
  private gpu: WebGpuAccelerator | null = null;
  private gpuDiagnostic = '';
  private gpuInstance: WebGpuAccelerator | null = null;
  private gpuInit?: Promise<void>;
  private gpuFrameHandle?: number;
  private gpuLastRaf?: number;
  private gpuFallbackTimer?: ReturnType<typeof setTimeout>;
  private gpuAccumulator = 0;
  private gpuStepping = false;
  private gpuSeedQueue: Promise<void> = Promise.resolve();
  private lastGpuNotify = 0;

  constructor(config: Partial<WorldConfig> = {}) {
    this.config = { ...DEFAULT_WORLD_CONFIG, ...config, bounds: { ...DEFAULT_WORLD_CONFIG.bounds, ...config.bounds }, groups: (config.groups ?? DEFAULT_WORLD_CONFIG.groups).map(g => ({ ...g })) };
    this.startBackend();
  }
  private transportRules(): RuleSpec[] {
    // Disabled rules are still probed by the engine compiler. Quarantine their
    // timed-out bodies on the wire only, retaining editable source in the UI.
    return copyRules(this.rules).map(rule => !rule.enabled && Object.hasOwn(this.recoveryDiagnostics, rule.id)
      ? { ...rule, code: '' } : rule);
  }
  private startBackend(forceFallback = false): void {
    if (!forceFallback && typeof window !== 'undefined' && typeof navigator !== 'undefined' && 'gpu' in navigator && navigator.gpu) {
      this.world = new SimulationWorld(this.config);
      this.world.setRules(this.transportRules());
      this.emitLocalSnapshot();
      this.gpuInit = this.startMainThreadGpu();
      return;
    }
    if (!forceFallback && typeof Worker !== 'undefined') {
      try {
        const worker = new Worker(new URL('./sim.worker.ts', import.meta.url), { type: 'module' });
        this.worker = worker;
        worker.onmessage = (event: MessageEvent<WorkerToMainMsg>) => {
          if (this.worker !== worker || this.disposed) return;
          this.lastMessageAt = performance.now();
          if (event.data.type === 'error') this.pendingResponses.clear();
          else this.pendingResponses.delete(event.data.type);
          this.clearWatchdog(); this.scheduleWatchdog();
          this.receive(event.data);
        };
        worker.onerror = event => {
          event.preventDefault();
          if (this.worker === worker && !this.disposed) this.recover('[工作线程错误] ' + conciseDiagnostic(event.message));
        };
        this.lastMessageAt = performance.now();
        this.send({ type: 'init', config: this.config, rules: this.transportRules(), playing: this.playing });
        if (this.selection.size) this.send({ type: 'setSelection', ids: [...this.selection], additive: false });
        this.scheduleWatchdog();
        return;
      } catch {
        // Worker construction can be unavailable in restricted/headless hosts.
        this.worker?.terminate(); this.worker = null;
      }
    }
    this.world = new SimulationWorld(this.config);
    this.world.setRules(this.transportRules());
    this.world.setSelection([...this.selection]);
    this.emitLocalSnapshot(); this.scheduleLocalFrame();
  }

  private async startMainThreadGpu(): Promise<void> {
    const gpu = await WebGpuAccelerator.tryCreate();
    if (!gpu || this.disposed) {
      if (!gpu) this.gpuDiagnostic = WebGpuAccelerator.initDiagnostic;
      if (!gpu && WebGpuAccelerator.initDiagnostic && this.lastSnapshot && !this.world?.hasEnabledJs && this.config.computeBackend !== 'cpu') {
        this.lastSnapshot = { ...this.lastSnapshot, backendNote: WebGpuAccelerator.initDiagnostic }; this.notify();
      }
      this.scheduleLocalFrame();
      return;
    }
    this.gpuDiagnostic = '';
    this.gpuInstance = gpu;
    const currentWorld = this.world;
    if (!currentWorld || !gpu.canRunOnGpu(this.config, currentWorld.compiledRules)) {
      this.scheduleLocalFrame();
      return;
    }
    if (this.frameTimer !== undefined) clearTimeout(this.frameTimer);
    this.frameTimer = undefined;
    this.gpu = gpu;
    this.gpuLastRaf = undefined; this.gpuAccumulator = 0;
    this.queueGpuSeed(currentWorld);
    this.startGpuFrames(); this.emitGpuSnapshot(performance.now());
  }

  private queueGpuSeed(world: SimulationWorld): void {
    const gpu = this.gpu;
    if (!gpu) return;
    const seed = async (): Promise<void> => {
      while (this.gpuStepping) await new Promise<void>(resolve => setTimeout(resolve, 0));
      if (this.gpu !== gpu || this.world !== world || this.disposed) return;
      this.gpuStepping = true;
      try {
        const ok = await gpu.encodeStepOnly(world, values => this.emitGpuMetrics(values), false, true);
        if (!ok && this.gpu === gpu) await this.switchGpuToCpu();
      } finally { this.gpuStepping = false; }
    };
    this.gpuSeedQueue = this.gpuSeedQueue.then(seed, seed);
  }

  private emitGpuMetrics(values: Float32Array): void {
    if (!this.lastSnapshot || this.disposed) return;
    const metrics = { ...this.lastSnapshot.metrics, polarization: values[0] || 0, avgNeighbors: values[1] || 0,
      meanSpeed: values[2] || 0, clusterIndex: values[3] || 0 };
    this.lastSnapshot = { ...this.lastSnapshot, metrics, colorBounds: { min: values[4] || 0, max: values[5] ?? 1 }, activeBackend: 'webgpu', backendNote: '零回读原生 WebGPU 直绘管线' };
    this.notify();
  }

  private emitGpuSnapshot(now: number): void {
    if (!this.world || !this.lastSnapshot) return;
    this.lastSnapshot = {
      ...this.lastSnapshot,
      activeBackend: 'webgpu',
      backendNote: '零回读原生 WebGPU 直绘管线',
      tick: this.world.tick,
      dim: this.config.dim,
      count: this.world.store.count,
      bounds: { ...this.config.bounds },
      selectedCount: this.selection.size,
      fps: this.playing ? this.fps : 0,
      positions: new Float32Array(0),
      colors: new Float32Array(0),
      scales: new Float32Array(0),
    };
    this.notify();
  }

  private async switchGpuToCpu(config?: Partial<WorldConfig>, rules?: RuleSpec[]): Promise<void> {
    if (!this.gpu || !this.world) return;
    const gpu = this.gpu;
    const world = this.world;
    this.stopGpuFrames();
    await gpu.syncToHost(world);
    if (this.gpu !== gpu || this.world !== world) return;
    this.gpu = null;
    if (gpu.lastDiagnostic) this.gpuDiagnostic = gpu.lastDiagnostic;
    if (config) { this.world.setConfig(config); this.config = { ...this.config, ...config, bounds: { ...this.config.bounds, ...config.bounds } }; }
    if (rules) { this.world.setRules(rules); this.rules = copyRules(rules); }
    this.emitLocalSnapshot();
    if (gpu.lastDiagnostic && this.lastSnapshot && !this.world.hasEnabledJs && this.config.computeBackend !== 'cpu') {
      this.lastSnapshot = { ...this.lastSnapshot, backendNote: gpu.lastDiagnostic };
    }
    this.scheduleLocalFrame();
  }
  private stopGpuFrames(): void { if(this.gpuFrameHandle!==undefined)cancelAnimationFrame(this.gpuFrameHandle); if(this.gpuFallbackTimer!==undefined)clearTimeout(this.gpuFallbackTimer); this.gpuFrameHandle=undefined;this.gpuFallbackTimer=undefined;this.gpuLastRaf=undefined;this.fps=0;this.gpuAccumulator=0; }
  private startGpuFrames(): void {
    if (!this.playing || !this.gpu || this.gpuFrameHandle !== undefined) return;
    const gpu = this.gpu;
    this.gpuLastRaf = undefined;
    const frame = (now: number): void => {
      if (this.disposed || !this.playing || this.gpu !== gpu) { this.gpuFrameHandle = undefined; return; }
      const previous = this.gpuLastRaf ?? now;
      const dtMs = now - previous;
      this.gpuLastRaf = now;
      if (dtMs > 0) {
        const instant = 1000 / dtMs;
        this.fps = this.fps === 0 ? instant : this.fps * 0.85 + instant * 0.15;
      }
      this.gpuAccumulator += Math.min(0.25, Math.max(0, dtMs / 1000));
      const interval = 1 / Math.max(1, this.config.ticksPerSecond);
      const substeps = Math.min(4, Math.floor(this.gpuAccumulator / interval));
      if (substeps > 0 && !this.gpuStepping) {
        this.gpuAccumulator -= substeps * interval;
        this.gpuStepping = true;
        void (async () => {
          for (let i = 0; i < substeps && this.playing && this.gpu === gpu && this.world; i++) {
            const ok = await gpu.encodeStepOnly(this.world, values => this.emitGpuMetrics(values));
            if (!ok) { await this.switchGpuToCpu(); break; }
          }
          this.gpuStepping = false;
        })();
      }
      if (now - this.lastGpuNotify >= 75) { this.lastGpuNotify = now; this.emitGpuSnapshot(now); }
      scheduleNext();
    };
    const scheduleNext = (): void => {
      if (this.disposed || !this.playing || this.gpu !== gpu) return;
      if (this.gpuFrameHandle !== undefined) cancelAnimationFrame(this.gpuFrameHandle);
      if (this.gpuFallbackTimer !== undefined) clearTimeout(this.gpuFallbackTimer);
      this.gpuFrameHandle = requestAnimationFrame(frame);
      this.gpuFallbackTimer = setTimeout(() => {
        this.gpuFallbackTimer = undefined;
        if (!this.disposed && this.playing && this.gpu === gpu) frame(performance.now());
      }, 24);
    };
    scheduleNext();
  }
  private receive(message: WorkerToMainMsg): void {
    if (this.disposed) return;
    switch (message.type) {
      case 'snapshot':
        this.config = { ...message.config, bounds: { ...message.config.bounds }, groups: message.config.groups.map(g => ({ ...g })) };
        this.paramSpecs = message.paramSpecs;
        this.lastSnapshot = { ...message.snapshot, diagnostics: { ...message.snapshot.diagnostics, ...this.recoveryDiagnostics } };
        if (this.lastSnapshot && this.lastSnapshot.activeBackend === 'cpu' && this.lastSnapshot.backendNote === '当前快照由 CPU 生成' && (this.gpuDiagnostic || WebGpuAccelerator.initDiagnostic)) {
          this.lastSnapshot = { ...this.lastSnapshot, backendNote: this.gpuDiagnostic || WebGpuAccelerator.initDiagnostic };
        }
        break;
      case 'rulesMeta':
        this.paramSpecs = message.paramSpecs;
        if (this.lastSnapshot) this.lastSnapshot = { ...this.lastSnapshot, diagnostics: { ...message.diagnostics, ...this.recoveryDiagnostics } };
        break;
      case 'error':
        if (this.lastSnapshot) this.lastSnapshot = { ...this.lastSnapshot,
          diagnostics: { ...this.lastSnapshot.diagnostics, $worker: message.message } };
        break;
    }
    this.notify();
  }
  private notify(): void {
    if (!this.lastSnapshot || this.disposed) return;
    for (const listener of [...this.listeners]) {
      if (this.disposed) break;
      listener({ ...this.getState(), snapshot: this.lastSnapshot });
    }
  }
  private clearWatchdog(): void {
    if (this.watchdog !== undefined) clearTimeout(this.watchdog);
    this.watchdog = undefined;
  }
  private scheduleWatchdog(): void {
    if (!this.worker || this.disposed || (!this.playing && !this.awaitingResponse) || this.watchdog !== undefined) return;
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined;
      if (performance.now() - this.lastMessageAt >= this.watchdogTimeout) this.recover(TIMEOUT_DIAGNOSTIC);
      else this.scheduleWatchdog();
    }, Math.max(1, this.watchdogTimeout - (performance.now() - this.lastMessageAt)));
  }
  private armWatchdog(expected: 'snapshot' | 'rulesMeta' = 'rulesMeta'): void {
    if (!this.worker) return;
    if (!this.playing && !this.awaitingResponse) this.lastMessageAt = performance.now();
    this.pendingResponses.add(expected);
    this.scheduleWatchdog();
  }
  private recover(diagnostic: string): void {
    this.clearWatchdog();
    this.worker?.terminate(); this.worker = null;
    const enabled = this.rules.filter(rule => rule.enabled);
    const culprit = [...this.ruleEditOrder].reverse().map(id => enabled.find(rule => rule.id === id)).find(Boolean) ?? enabled.at(-1);
    if (culprit) {
      this.rules = this.rules.map(rule => rule.id === culprit.id ? { ...rule, enabled: false } : rule);
      this.recoveryDiagnostics = { ...this.recoveryDiagnostics, [culprit.id]: diagnostic };
    } else {
      // No remaining rule can be disabled; avoid an endless broken-host loop.
      this.playing = false;
      this.recoveryDiagnostics = { ...this.recoveryDiagnostics, $worker: diagnostic };
    }
    if (this.lastSnapshot) this.lastSnapshot = { ...this.lastSnapshot,
      diagnostics: { ...this.lastSnapshot.diagnostics, ...this.recoveryDiagnostics } };
    this.pendingResponses.clear();
    if (culprit) this.pendingResponses.add('snapshot');
    this.lastMessageAt = performance.now();
    // A host that cannot load even a rule-free worker can still run in process.
    this.startBackend(!culprit && diagnostic !== TIMEOUT_DIAGNOSTIC);
    if (this.worker) this.notify();
  }
  private markModified(id: string, clearDiagnostic = true): void {
    this.ruleEditOrder = [...this.ruleEditOrder.filter(previous => previous !== id), id];
    if (clearDiagnostic) delete this.recoveryDiagnostics[id];
  }
  private emitLocalSnapshot(): void {
    if (!this.world || this.disposed) return;
    this.receive({ type: 'snapshot', snapshot: this.world.buildSnapshot(this.playing ? this.fps : 0),
      paramSpecs: this.world.getCompiledParamSpecs(), config: this.world.getConfig() });
  }
  private intervalMs(): number { return Math.max(8, Math.round(1000 / Math.max(1, this.config.ticksPerSecond))); }
  private scheduleLocalFrame(delay = this.intervalMs()): void {
    if (!this.world || !this.playing || this.disposed || this.frameTimer !== undefined) return;
    this.frameTimer = setTimeout(() => {
      this.frameTimer = undefined;
      const start = performance.now();
      if (this.lastFrame !== undefined && start > this.lastFrame) {
        const measured = 1000 / (start - this.lastFrame);
        this.fps = this.fps === 0 ? measured : this.fps * 0.85 + measured * 0.15;
      }
      this.lastFrame = start;
      this.world!.step(); this.emitLocalSnapshot();
      this.scheduleLocalFrame(Math.max(0, this.intervalMs() - (performance.now() - start)));
    }, delay);
  }
  private send(message: MainToWorkerMsg): void {
    if (this.disposed) return;
    if (this.worker) { this.worker.postMessage(message); return; }
    const world = this.world;
    if (!world) return;
    switch (message.type) {
      case 'init':
        if (this.frameTimer !== undefined) clearTimeout(this.frameTimer);
        this.frameTimer = undefined; this.lastFrame = undefined; this.fps = 0;
        this.world = new SimulationWorld(message.config);
        this.world.setRules(message.rules);
        this.scheduleLocalFrame();
        this.emitLocalSnapshot();
        return;
      case 'setPlaying':
        if (this.frameTimer !== undefined) clearTimeout(this.frameTimer);
        this.frameTimer = undefined; this.lastFrame = undefined; this.fps = 0;
        this.scheduleLocalFrame(); break;
      case 'stepOnce': world.step(message.substeps ?? 1); break;
      case 'reset': world.reset(); break;
      case 'setConfig':
        world.setConfig(message.config);
        if (message.config.ticksPerSecond !== undefined) {
          if (this.frameTimer !== undefined) clearTimeout(this.frameTimer);
          this.frameTimer = undefined; this.lastFrame = undefined; this.fps = 0; this.scheduleLocalFrame();
        }
        break;
      case 'setRules': world.setRules(message.rules); break;
      case 'updateRuleParams': world.updateRuleParams(message.ruleId, message.values); break;
      case 'setSelection': world.setSelection(message.ids, message.additive); break;
      case 'clearSelection': world.clearSelection(); break;
    }
    this.emitLocalSnapshot();
  }
  subscribe(listener: SimClientStateListener): () => void {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    if (this.lastSnapshot) listener({ ...this.getState(), snapshot: this.lastSnapshot });
    return () => { this.listeners.delete(listener); };
  }
  setPlaying(playing: boolean): void {
    if (this.disposed || this.playing === playing) return;
    if (playing && !this.awaitingResponse) this.lastMessageAt = performance.now();
    this.playing = playing;
    if (this.gpu) { if (playing) this.startGpuFrames(); else this.stopGpuFrames(); }
    if (!this.gpu) this.send({ type: 'setPlaying', playing });
    this.clearWatchdog(); this.scheduleWatchdog();
    if (this.worker || this.gpu) { if(this.gpu)this.emitGpuSnapshot(performance.now()); else this.notify(); }
  }
  togglePlaying(): void { this.setPlaying(!this.playing); }
  stepOnce(): void {
    if (this.disposed) return;
    if (this.gpu && this.world) {
      void this.gpu.encodeStepOnly(this.world, values => this.emitGpuMetrics(values));
      this.emitGpuSnapshot(performance.now()); return;
    }
    this.armWatchdog('snapshot'); this.send({ type: 'stepOnce' });
  }
  reset(): void {
    if (this.disposed) return;
    this.selection.clear();
    if (this.gpu && this.world) { this.world.reset(); this.queueGpuSeed(this.world); this.emitGpuSnapshot(performance.now()); return; }
    this.send({ type: 'reset' });
  }
  setConfig(partial: Partial<WorldConfig>): void {
    if (this.disposed) return;
    if ((partial.count !== undefined && partial.count !== this.config.count) ||
      (partial.seed !== undefined && partial.seed !== this.config.seed) ||
      (partial.spawnLayout !== undefined && partial.spawnLayout !== this.config.spawnLayout) ||
      (this.config.spawnLayout === 'grid' && (partial.dim !== undefined && partial.dim !== this.config.dim || !!partial.bounds))) this.selection.clear();
    this.config = { ...this.config, ...partial, bounds: { ...this.config.bounds, ...partial.bounds }, groups: (partial.groups ?? this.config.groups).map(g => ({ ...g })) };
    if (this.gpu && this.world) {
      if (partial.computeBackend === 'cpu') { this.gpuDiagnostic = ''; void this.switchGpuToCpu(partial); return; }
      this.world.setConfig(partial);
      if (!this.playing) this.queueGpuSeed(this.world);
      this.emitGpuSnapshot(performance.now()); return;
    }
    if (this.gpuInstance && this.config.computeBackend !== 'cpu' && this.world) { this.world.setConfig(partial); if(this.gpuInstance.canRunOnGpu(this.config,this.world.compiledRules)){if (this.frameTimer !== undefined) { clearTimeout(this.frameTimer); this.frameTimer = undefined; } this.gpu=this.gpuInstance;this.queueGpuSeed(this.world);this.emitGpuSnapshot(performance.now());this.startGpuFrames();return;} }
    this.send({ type: 'setConfig', config: partial });
  }
  setRules(rules: RuleSpec[]): void {
    if (this.disposed) return;
    const previous = new Map(this.rules.map(rule => [rule.id, rule]));
    const next = copyRules(rules).map(rule => ({ ...rule,
      paramValues: { ...previous.get(rule.id)?.paramValues, ...rule.paramValues } }));
    for (const rule of next) {
      if (!sameRule(previous.get(rule.id), rule)) {
        this.markModified(rule.id, rule.enabled || previous.get(rule.id)?.code !== rule.code);
      }
    }
    for (const id of Object.keys(this.recoveryDiagnostics)) if (!next.some(rule => rule.id === id)) delete this.recoveryDiagnostics[id];
    this.rules = next;
    if (this.gpu && this.world) {
      if (next.some(rule => rule.enabled && rule.language === 'js')) { void this.switchGpuToCpu(undefined, this.transportRules()); return; }
      this.world.setRules(this.transportRules());
      this.paramSpecs = this.world.getCompiledParamSpecs();
      this.lastSnapshot = this.lastSnapshot ? { ...this.lastSnapshot, diagnostics: { ...this.world.getRuleDiagnostics(), ...this.recoveryDiagnostics } } : null;
      if (!this.playing) this.queueGpuSeed(this.world);
      this.emitGpuSnapshot(performance.now()); return;
    }
    if (this.gpuInstance && this.config.computeBackend !== 'cpu') {
      this.world ??= new SimulationWorld(this.config); this.world.setRules(this.transportRules());
      if (this.gpuInstance.canRunOnGpu(this.config, this.world.compiledRules)) { if (this.frameTimer !== undefined) { clearTimeout(this.frameTimer); this.frameTimer = undefined; } this.gpu=this.gpuInstance;this.paramSpecs=this.world.getCompiledParamSpecs();this.lastSnapshot=this.lastSnapshot?{...this.lastSnapshot,diagnostics:{...this.world.getRuleDiagnostics(),...this.recoveryDiagnostics}}:null;this.queueGpuSeed(this.world);this.emitGpuSnapshot(performance.now());this.startGpuFrames();return; }
    }
    this.armWatchdog(); this.send({ type: 'setRules', rules: this.transportRules() });
  }
  updateRuleParams(ruleId: string, values: Record<string, number>): void {
    if (this.disposed || !this.rules.some(rule => rule.id === ruleId)) return;
    const valid = Object.fromEntries(Object.entries(values).filter(([key, value]) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) && Number.isFinite(value)));
    this.markModified(ruleId, this.rules.some(rule => rule.id === ruleId && rule.enabled));
    this.rules = this.rules.map(rule => rule.id === ruleId ? { ...rule, paramValues: { ...rule.paramValues, ...valid } } : rule);
    if (this.gpu && this.world) {
      this.world.updateRuleParams(ruleId, valid);
      if (!this.playing) void this.gpu.encodeStepOnly(this.world, values => this.emitGpuMetrics(values), false, true);
      this.emitGpuSnapshot(performance.now()); return;
    }
    this.armWatchdog(); this.send({ type: 'updateRuleParams', ruleId, values: valid });
  }
  loadPreset(preset: PresetDefinition): void {
    if (this.disposed) return;
    this.config = { ...this.config, ...preset.config, bounds: { ...this.config.bounds, ...preset.config.bounds }, groups: (preset.config.groups ?? DEFAULT_WORLD_CONFIG.groups).map(g => ({ ...g })),
      spawnLayout: preset.config.spawnLayout ?? DEFAULT_WORLD_CONFIG.spawnLayout, ticksPerSecond: preset.config.ticksPerSecond ?? DEFAULT_WORLD_CONFIG.ticksPerSecond };
    this.rules = copyRules(preset.rules);
    this.ruleEditOrder = this.rules.map(rule => rule.id);
    this.recoveryDiagnostics = {};
    this.selection.clear();
    // Reinitialize once so previous parameter overrides cannot leak into presets.
    if (this.gpu) this.stopGpuFrames();
    const nextWorld = new SimulationWorld(this.config); nextWorld.setRules(this.transportRules());
    if (this.gpuInstance?.canRunOnGpu(this.config, nextWorld.compiledRules)) {
      if (this.frameTimer !== undefined) { clearTimeout(this.frameTimer); this.frameTimer = undefined; }
      this.world = nextWorld; this.gpu = this.gpuInstance; this.paramSpecs = nextWorld.getCompiledParamSpecs();
      if (this.lastSnapshot) this.lastSnapshot = { ...this.lastSnapshot, diagnostics: { ...nextWorld.getRuleDiagnostics() } };
      this.queueGpuSeed(nextWorld); this.emitGpuSnapshot(performance.now()); this.startGpuFrames(); return;
    }
    this.gpu = null;
    this.armWatchdog('snapshot');
    this.worker ? this.send({ type: 'init', config: this.config, rules: this.transportRules(), playing: this.playing }) : (this.world = nextWorld, this.emitLocalSnapshot(), this.scheduleLocalFrame());
  }
  selectParticles(ids: number[], additive = false): void {
    if (this.disposed) return;
    if (!additive) this.selection.clear();
    for (const id of ids) if (Number.isInteger(id) && id >= 0 && id < this.config.count) this.selection.add(id);
    if (this.gpu && this.world) { this.world.setSelection([...this.selection]); if(!this.playing)this.queueGpuSeed(this.world); this.emitGpuSnapshot(performance.now()); return; }
    this.send({ type: 'setSelection', ids: [...this.selection], additive: false });
  }
  clearSelection(): void {
    if (this.disposed) return;
    this.selection.clear();
    if (this.gpu && this.world) { this.world.clearSelection(); if(!this.playing)this.queueGpuSeed(this.world); this.emitGpuSnapshot(performance.now()); return; }
    this.send({ type: 'clearSelection' });
  }
  async syncGpuPositions(): Promise<Float32Array> {
    if (this.gpu && this.world) await this.gpu.syncToHost(this.world);
    if (!this.world) return new Float32Array(0);
    const snapshot = this.world.buildSnapshot();
    return snapshot.positions;
  }
  async selectParticlesInRect(rect: { minX: number; minY: number; maxX: number; maxY: number },
    projectToScreen: (x: number, y: number, z: number) => { sx: number; sy: number; visible: boolean }, additive = false): Promise<number[]> {
    const positions = await this.syncGpuPositions();
    const ids = findParticlesInScreenRect(positions, this.config.count, this.config.dim, projectToScreen, rect);
    this.selectParticles(ids, additive);
    return ids;
  }
  getState() {
    return { snapshot: this.lastSnapshot,
      paramSpecs: Object.fromEntries(Object.entries(this.paramSpecs).map(([id, specs]) => [id, specs.map(spec => ({ ...spec }))])),
      config: { ...this.config, bounds: { ...this.config.bounds }, groups: this.config.groups.map(g => ({ ...g })) }, playing: this.playing, rules: copyRules(this.rules), gpu: this.gpu };
  }
  getGpuAccelerator(): WebGpuAccelerator | null { return this.gpu; }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true; this.playing = false;
    this.clearWatchdog();
    if (this.frameTimer !== undefined) clearTimeout(this.frameTimer);
    this.frameTimer = undefined;
    this.stopGpuFrames();
    this.worker?.terminate(); this.worker = null; this.world = null; this.listeners.clear();
  }
}



