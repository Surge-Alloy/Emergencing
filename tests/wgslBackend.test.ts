import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_PARTICLES, type RuleSpec } from '../src/engine/types';
import { ParticleStore } from '../src/engine/particleStore';
import { SpatialHashGrid } from '../src/engine/spatialGrid';
import { SimulationWorld } from '../src/engine/world';
import { WebGpuAccelerator } from '../src/engine/webgpuEngine';
import * as kernels from '../src/engine/webgpuKernels';
import { LINE_SHADER, PARTICLE_SHADER, WebGpuCanvasRenderer } from '../src/engine/webgpuRenderer';
import { DslRuleCompiler } from '../src/rules/dslCompiler';
import { PRESETS } from '../src/presets/presets';
import { parseRuleGroupFile, validConfig } from '../src/presets/ruleGroupFile';
import { defaultWorkspace, parseWorkspace } from '../src/workspace';
import { SimClient } from '../src/worker/simClient';
import type { MainToWorkerMsg, WorkerToMainMsg } from '../src/worker/protocol';

const compiler = new DslRuleCompiler();
const rule = (code: string, id = 'motion'): RuleSpec => ({
  id, name: '测试规则', enabled: true, language: 'dsl', paramValues: {},
  scope: { mode: 'all', groupsMask: 255, rangeStart: 0, rangeEnd: 0 }, code,
});
const allConstructs = `param gain = 2 [0 .. 10 : 0.1]
let factor = param("factorValue", 1.5)
let mask = (G0 | G1) & ALL
let nb = nearest(5, 80, mask)
let ns = within(100, 64, ALL)
let v = nb.mean_vel + ns.mean_pos - pos + nb.separation(20)
v += cross(norm(pos), vel) + group_center(group) + mean_vel - center
v *= factor
v /= gain
v.z = (dim == 2) ? 0 : v.z
let t = len_sq(v) + dot(pos,vel) + dist(pos,center)
t += sqrt(-1) + pow(-2,3) + smoothstep(0, 10, speed) + round(-2.5)
t += hypot(x, y, z) + hypot(vx,vy) + vz + mass + bounds.x + half_w + half_h + half_d
t += pitch + time + dt + tick + count + atan2(y,x) + ns.count
let flag = selected or (true and rand() > 0.5)
for n in nb {
  t += n.id + n.group + n.dist + n.mem[3]
  v += n.dir + n.pos + n.offset + n.vel
}
for i in 0 .. 4 {
  if i == 1 { continue } else if i > 2 { break }
  mem[i] = t % 3
}
mem[0] += mem[1] / 0
accel += limit(v, 3)
accel.y -= 1
force += v * gain
vel_delta -= lerp(pos, v, 0.2)
steer(v); align(v, 2, 8); repel(pos, 50); damp(0.1)
let col = flag ? rgb(1,2,3) : hsl(120,0.5,0.3)
color = col
color = color01(0,0.5,1)
color = vec(1,0,0)
set_color(255,0,0); set_rgb(2,3,4); set_hsl(20,0.3,0.1); set_scale(1)
scale = clamp(1 + rand(), 0.1, 2)`;

function checkModule(source: string) {
  const result = compiler.compile(source);
  expect(result.ok, result.error).toBe(true);
  expect(result.transpiledJs).toBeTruthy();
  const code = result.transpiledWgsl!;
  expect(code).toContain('@compute @workgroup_size(64)');
  expect(code).toMatch(/__ops\s*>=\s*50000u/);
  expect(code).not.toMatch(/undefined|NaN|[^\x00-\x7f]/);
  const stack: string[] = [];
  const pairs: Record<string, string> = { '(': ')', '{': '}', '[': ']' };
  for (const c of code.match(/[(){}\[\]]/g)!) {
    if (pairs[c]) stack.push(pairs[c]);
    else if (stack.pop() !== c) throw new Error('着色器括号不匹配');
  }
  expect(stack).toEqual([]);
  return code;
}

describe('dual DSL emission', () => {
  it('lowers typed expressions, scoped loops, neighbor fields, memory and outputs', () => {
    const shader = checkModule(allConstructs);
    for (let i = 0; i <= 10; i++) expect(shader).toContain(`@binding(${i})`);
    const main = shader.slice(shader.indexOf('@compute'));
    for (const token of ['nearest(&', 'within(&', 'aggregate_neighbors', 'neighbor_delta', 'dsl_get_mem',
      'dsl_set_mem', 'dsl_rand(&rng_state)', 'dsl_add_accel', 'dsl_add_force', 'dsl_add_vel', 'dsl_damp',
      'dsl_steer_toward', 'dsl_steer_vel', 'dsl_repel_from', 'dsl_set_color', 'dsl_set_rgb', 'dsl_set_hsl',
      'dsl_set_scale', 'apply_color', 'if (!budget()) { break; }']) expect(main).toContain(token);
  });
  it('packs 32 unique parameters in declaration order and rejects overflow', () => {
    const params = Array.from({ length: 32 }, (_, i) => `param p${i} = ${i}`).join('\n');
    const shader = checkModule(params + '\nscale = p31');
    expect(shader).toContain('u.params[7u][3u]');
    expect(compiler.compile(params + '\nparam extra = 0')).toMatchObject({ ok: false, errorLine: 33 });
    expect(compiler.compile("let a=param('key',1); let b=param('key',1)").params).toHaveLength(1);
  });
  it('emits both targets for every rule in all eight pure DSL presets', () => {
    const presets = PRESETS.filter(p => p.rules.every(r => r.language === 'dsl'));
    expect(presets).toHaveLength(8);
    for (const preset of presets) for (const r of preset.rules) {
      const shader = checkModule(r.code);
      const main = shader.slice(shader.indexOf('@compute'));
      expect(main).toContain('fn main(@builtin(global_invocation_id)');
      if (r.kind === 'color') {
        expect(main).toContain('apply_color(');
        expect(main).toContain('dsl_set_scale(');
      } else {
        expect(main).toMatch(/(?:within|nearest)\(&/);
      }
    }
  });
  it('uses streaming within state and compact nearest state', () => {
    const streamingIds = ['dsl-supernova-shockwave', 'dsl-lorenz-attractor', 'dsl-thomas-labyrinth',
      'dsl-chladni-cymatics', 'dsl-hopf-fibration', 'dsl-fireflies'];
    for (const preset of PRESETS.filter(p => streamingIds.includes(p.id))) {
      for (const spec of preset.rules.filter(r => r.language === 'dsl')) {
        const result = compiler.compile(spec.code);
        expect(result.ok, result.error).toBe(true);
        expect(result.transpiledWgsl).not.toContain('NearestSet');
        expect(result.transpiledWgsl).not.toMatch(/array<[^>]+, 64>/);
      }
    }
    const nearestPreset = PRESETS.find(p => p.id === 'dsl-boids');
    expect(nearestPreset).toBeTruthy();
    const nearestRules = nearestPreset!.rules.filter(r => r.language === 'dsl' && r.code.includes('nearest('));
    expect(nearestRules.length).toBeGreaterThan(0);
    for (const spec of nearestRules) {
      const result = compiler.compile(spec.code);
      expect(result.transpiledWgsl).toContain('NearestSet');
      expect(result.transpiledWgsl).toContain('array<u32, 32>');
    }
  });
  it('queries neighbor cells and retains the scan uniform binding', () => {
    const shader = checkModule('let nb = within(80); let near = nearest(4, 80); mem[0] += nb.count + near.count');
    expect(shader).toContain('cellSpan[gridIndex(');
    expect(shader).toContain('for (var slot = span.x; slot < span.y; slot++)');
    expect(shader).not.toContain('for (var slot = 0u; slot < u.count; slot++)');
    expect(kernels.scanBlocksPrefixShader).toContain('_ = u.count;');
  });
});

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('capacity and backend configuration', () => {
  it('supports 65536 IDs, including the last ID, and steps 20000 particles', () => {
    expect(MAX_PARTICLES).toBe(65536);
    expect(new ParticleStore().capacity).toBe(MAX_PARTICLES);
    expect(new SpatialHashGrid().maxParticles).toBe(MAX_PARTICLES);
    const w = new SimulationWorld({ count: MAX_PARTICLES });
    w.setSelection([65535]);
    expect(w.store.selected[65535]).toBe(1);
    w.setConfig({ count: 20000 });
    w.setRules([rule('mem[0] = id; accel += vec(1,2,3)')]);
    w.step();
    expect(w.store.mem[19999 * 4]).toBe(19999);
    expect(w.store.posZ[19999]).toBe(0);
    expect(Number.isFinite(w.store.velX[19999])).toBe(true);
  });
  it('normalizes old workspaces and imports but rejects invalid options and counts', () => {
    const w = defaultWorkspace();
    delete w.config.computeBackend; delete w.config.renderStyle;
    w.config.count = MAX_PARTICLES;
    const file = { schemaVersion: 1 as const, name: '测试', id: 'old', summary: '', config: w.config, rules: w.rules };
    w.customPresets.push(file);
    const defaults = { computeBackend: 'auto', renderStyle: 'glow' };
    expect(parseRuleGroupFile(JSON.stringify(file))?.config).toMatchObject(defaults);
    const restored = parseWorkspace(JSON.stringify(w))!;
    expect(restored.config).toMatchObject(defaults);
    expect(restored.customPresets[0].config).toMatchObject(defaults);
    expect(validConfig({ ...w.config, renderStyle: 'solid', computeBackend: 'webgpu' })).toBe(true);
    for (const invalid of [{ count: 65537 }, { computeBackend: 'bad' }, { renderStyle: 'bad' }]) {
      expect(validConfig({ ...w.config, ...invalid })).toBe(false);
    }
  });
  it.each(['auto', 'cpu', 'webgpu'] as const)('uses CPU without navigator.gpu for %s', async computeBackend => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('Worker', undefined);
    expect(await WebGpuAccelerator.tryCreate()).toBeNull();
    const client = new SimClient({ count: 3, computeBackend });
    client.setRules([rule('accel += vec(1,2)')]);
    client.stepOnce();
    expect(client.getState().snapshot).toMatchObject({ tick: 1, activeBackend: 'cpu',
      backendNote: computeBackend === 'cpu' ? '手动指定 CPU 线程' : '环境未启用 WebGPU / CPU 运行' });
    client.dispose();
  });
});

// Simulate command ordering and buffer contents, not WGSL execution
function mockDevice() {
  vi.stubGlobal('GPUBufferUsage', { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 });
  vi.stubGlobal('GPUMapMode', { READ: 1 });
  const map = vi.fn(async () => {});
  const unmap = vi.fn();
  const buffers: Uint8Array[] = [];
  const dispatch = vi.fn();
  let lose!: () => void;
  const device = {
    lost: new Promise<void>(resolve => { lose = resolve; }),
    createBuffer({ size }: { size: number }) {
      const bytes = new Uint8Array(size);
      buffers.push(bytes);
      return Object.assign(bytes, { mapAsync: map, unmap,
        getMappedRange: (offset: number, length: number) => bytes.buffer.slice(offset, offset + length) });
    },
    createShaderModule: vi.fn(({ code }: { code: string }) => ({
      code, getCompilationInfo: async () => ({ messages: [] as { type: string }[] }),
    })),
    createComputePipeline: vi.fn(() => ({ getBindGroupLayout: () => ({}) })),
    createBindGroup: vi.fn((descriptor: GPUBindGroupDescriptor) => descriptor),
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(async () => undefined),
    createCommandEncoder: () => ({
      beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups: dispatch, end() {} }),
      copyBufferToBuffer(src: Uint8Array, from: number, dst: Uint8Array, to: number, length: number) {
        dst.set(src.subarray(from, from + length), to);
      },
      finish() { return {}; },
    }),
    queue: {
      writeBuffer: vi.fn((dst: Uint8Array, offset: number, source: ArrayBuffer | ArrayBufferView) => {
        dst.set(source instanceof ArrayBuffer ? new Uint8Array(source) :
          new Uint8Array(source.buffer, source.byteOffset, source.byteLength), offset);
      }),
      submit: vi.fn(),
    },
  };
  const requestDevice = vi.fn(async () => device);
  const adapter = { limits: { maxStorageBuffersPerShaderStage: 10 }, requestDevice };
  vi.stubGlobal('navigator', { gpu: { requestAdapter: async () => adapter } });
  return { device, adapter, buffers, dispatch, map, unmap, lose };
}

describe('live backend transitions', () => {
  it.each([
    ['Intel(R) Iris(R) Xe Graphics', true], ['NVIDIA GeForce RTX 3060', false],
    ['Intel Arc A770', false], ['AMD Radeon 780M', true], ['AMD Radeon RX 6800', false],
    ['SwiftShader', true], ['', false],
  ] as const)('identifies adapter %s', async (description, integrated) => {
    const { adapter } = mockDevice();
    Object.assign(adapter, { info: { description } });
    const gpu = await WebGpuAccelerator.tryCreate();
    expect(gpu?.adapterName).toBe(description);
    expect(gpu?.isIntegratedGpu).toBe(integrated);
  });

  it('uploads only dirty metadata without touching live trajectories', async () => {
    const { device, buffers } = mockDevice();
    const gpu = (await WebGpuAccelerator.tryCreate())!;
    const w = new SimulationWorld({ count: 8 });
    await gpu.encodeStepOnly(w);
    const kin = w.hostRevision, meta = w.hostMetaRevision;
    device.queue.writeBuffer.mockClear();
    const groups = [{ name: '新组', color: '#ff0000', ratio: 100 }];
    w.setConfig({ groups, bounds: w.getConfig().bounds, boundary: 'wrap', damping: 0.2, dt: 0.01,
      maxSpeed: 50, initialSpeed: 20, cellSize: 12, ticksPerSecond: 30 });
    await gpu.encodeStepOnly(w);
    expect(w.hostMetaRevision).toBe(meta);
    expect(device.queue.writeBuffer.mock.calls.some(([dst]) => dst === buffers[4])).toBe(false);
    w.setSelection([2]);
    await gpu.encodeStepOnly(w);
    expect(new Uint32Array(buffers[4].buffer)[2]).toBe(256);
    w.setConfig({ groups: [{ ...groups[0], ratio: 5 }] });
    await gpu.encodeStepOnly(w);
    expect(w.hostMetaRevision).toBe(meta + 2);
    expect(w.hostRevision).toBe(kin);
    expect(device.queue.writeBuffer.mock.calls.filter(([dst]) => dst === buffers[4])).toHaveLength(2);
    expect(device.queue.writeBuffer.mock.calls.some(([dst]) => buffers.slice(0, 3).includes(dst))).toBe(false);
  });

  it('keeps live GPU state across appearance, selection, spatial, rule and backend edits', async () => {
    const { adapter, device, buffers } = mockDevice();
    Object.assign(adapter, { requestAdapterInfo: async () => ({ description: 'Intel Iris\u00b7Xe... ' }) });
    vi.stubGlobal('window', {});
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const client = new SimClient({ count: 8, computeBackend: 'auto' });
    try {
      await vi.waitFor(() => expect(device.queue.submit).toHaveBeenCalled());
      expect(client.getState().snapshot).toMatchObject({ gpuAdapter: 'Intel Iris/Xe', gpuIntegrated: true,
        backendNote: '零回读原生 WebGPU 直绘管线 / Intel Iris/Xe' });
      vi.useFakeTimers();
      client.setPlaying(true);
      await vi.advanceTimersByTimeAsync(48);
      client.setConfig({ colorMode: 'group' });
      const tick = client.getState().snapshot!.tick;
      expect(tick).toBeGreaterThan(0);
      // Stand in for shader writes: the host store still contains the initial state
      const [pos, vel, mem] = buffers.slice(0, 3).map(b => new Float32Array(b.buffer));
      pos[0] = 23; vel[0] = 7; mem[0] = 42;
      device.queue.writeBuffer.mockClear();
      for (const colorMode of ['speed', 'density', 'rule'] as const) client.setConfig({ colorMode });
      client.setConfig({ renderStyle: 'solid', computeBackend: 'webgpu' });
      client.selectParticles([2]);
      client.setRules([{ ...rule('color = rgb(255,0,0)'), kind: 'color' }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(client.getState().snapshot).toMatchObject({ tick, selectedCount: 1, activeBackend: 'webgpu' });
      expect(device.queue.writeBuffer.mock.calls.some(([dst]) => buffers.slice(0, 3).includes(dst))).toBe(false);
      expect([pos[0], vel[0], mem[0]]).toEqual([23, 7, 42]);
      client.setConfig({ dim: 3 });
      await vi.advanceTimersByTimeAsync(0);
      expect(pos[2]).not.toBe(0);
      expect([pos[0], vel[0], mem[0]]).toEqual([23, 7, 42]);
      client.setConfig({ computeBackend: 'cpu' });
      client.setConfig({ colorMode: 'speed' });
      await vi.advanceTimersByTimeAsync(0);
      expect(client.getState().snapshot).toMatchObject({ tick, activeBackend: 'cpu' });
      expect(client.getState().snapshot!.positions[0]).toBe(23);
      expect(client.getState().config.colorMode).toBe('speed');
      client.stepOnce();
      const evolved = client.getState().snapshot!.positions[0];
      expect(evolved).toBeGreaterThan(23);
      client.setConfig({ computeBackend: 'webgpu' });
      await vi.advanceTimersByTimeAsync(0);
      expect(client.getState().snapshot).toMatchObject({ tick: tick + 1, activeBackend: 'webgpu' });
      expect(pos[0]).toBe(evolved);
      expect(mem[0]).toBe(42);
      client.setRules([{ ...rule(''), language: 'js' }]);
      client.setConfig({ colorMode: 'rule' });
      client.setRules([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(client.getState()).toMatchObject({ playing: true, rules: [], config: { colorMode: 'rule' },
        snapshot: { tick: tick + 1, activeBackend: 'webgpu' } });
      expect(pos[0]).toBe(evolved);
    } finally { client.dispose(); vi.useRealTimers(); }
  });

  it('serializes concurrent readbacks behind the in-flight step', async () => {
    const { map } = mockDevice();
    const gpu = (await WebGpuAccelerator.tryCreate())!;
    const w = new SimulationWorld({ count: 2 });
    await gpu.encodeStepOnly(w);
    let release!: () => void;
    map.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const step = gpu.encodeStepOnly(w);
    const a = gpu.syncToHost(w), b = gpu.syncToHost(w);
    await step;
    await vi.waitFor(() => expect(map).toHaveBeenCalledTimes(1));
    release();
    await Promise.all([a, b]);
    expect(map).toHaveBeenCalledTimes(2);
    expect(w.tick).toBe(2);
  });
});

describe('overload protection', () => {
  it('stops the GPU loop on sustained stutter and resumes at the same tick and position', async () => {
    const { device, buffers } = mockDevice();
    vi.stubGlobal('window', {});
    let frame!: FrameRequestCallback;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frame = cb; return 1; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const client = new SimClient({ count: 8 });
    try {
      await vi.waitFor(() => expect(device.queue.submit).toHaveBeenCalled());
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      let now = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const positions = new Float32Array(buffers[0].buffer);
      positions[0] = 71;
      client.setPlaying(true);
      for (let i = 0; i <= 11; i++) {
        now = i * 250;
        frame(now);
        await vi.advanceTimersByTimeAsync(0);
      }
      const tick = client.getState().snapshot!.tick;
      expect(tick).toBeGreaterThan(0);
      expect(client.getState().playing).toBe(false);
      expect(client.getState().overloadAlert).toContain('[过载保护]');
      expect(vi.getTimerCount()).toBe(0);
      client.resumeFromOverload();
      expect(client.getState()).toMatchObject({ playing: true, overloadAlert: null, snapshot: { tick } });
      expect(positions[0]).toBe(71);
    } finally { client.dispose(); vi.useRealTimers(); }
  });

  it.each([60, 1])('measures sustained frame gaps at %i Hz without adding timers', ticksPerSecond => {
    vi.useFakeTimers();
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('navigator', {});
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const client = new SimClient({ count: 1400, ticksPerSecond });
    try {
      client.setPlaying(true);
      const frame = () => { now += ticksPerSecond === 1 ? 1000 : 250; vi.advanceTimersToNextTimer(); };
      for (let i = 0; i < 10; i++) frame();
      expect(client.getState().playing).toBe(true);
      frame();
      if (ticksPerSecond === 1) {
        expect(client.getState()).toMatchObject({ playing: true, overloadAlert: null });
        return;
      }
      const paused = client.getState();
      expect(paused.playing).toBe(false);
      expect(paused.overloadAlert).toContain('[过载保护]');
      expect(paused.snapshot!.tick).toBe(11);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(2000);
      expect(client.getState().snapshot!.positions).toEqual(paused.snapshot!.positions);
      client.dismissOverloadAlert();
      expect(client.getState()).toMatchObject({ playing: false, overloadAlert: null });
      client.resumeFromOverload(true);
      expect(client.getState()).toMatchObject({ playing: true, overloadAlert: null, config: { count: 700 } });
      client.setOverloadProtection(false);
      for (let i = 0; i < 15; i++) frame();
      expect(client.getState()).toMatchObject({ playing: true, overloadProtectionEnabled: false });
    } finally { client.dispose(); vi.useRealTimers(); }
  });
});

describe('WebGPU command stream', () => {
  it('keeps workgroup storage within the WebGPU 16 KB limit for every exported shader', () => {
    const shaders = [...Object.values(kernels), PARTICLE_SHADER, LINE_SHADER].filter((value): value is string => typeof value === 'string');
    for (const shader of shaders) {
      let bytes = 0;
      for (const match of shader.matchAll(/var\s*<\s*workgroup\s*>\s*\w+\s*:\s*array\s*<\s*(vec4f|vec2f|vec2u|vec4u|f32|u32)\s*,\s*(\d+)\s*>/g)) {
        const size = match[1].startsWith('vec4') ? 16 : match[1].startsWith('vec2') ? 8 : 4;
        bytes += size * Number(match[2]);
      }
      expect(bytes, `workgroup storage ${bytes} bytes`).toBeLessThanOrEqual(16384);
    }
  });
  it('does not assign to multi-component swizzles in exported WGSL shaders', () => {
    const shaders = [...Object.values(kernels), PARTICLE_SHADER, LINE_SHADER].filter((value): value is string => typeof value === 'string');
    const swizzleAssignment = /\.[xyzwrgba]{2,4}\s*[+\-*\/]?=/;
    for (const shader of shaders) expect(shader).not.toMatch(swizzleAssignment);
  });
  it('keeps brackets balanced in every exported WGSL shader', () => {
    const shaders = [...Object.values(kernels), PARTICLE_SHADER, LINE_SHADER].filter((value): value is string => typeof value === 'string');
    for (const shader of shaders) {
      const stack: string[] = [];
      const pairs: Record<string, string> = { ')': '(', '}': '{', ']': '[' };
      for (const char of shader) {
        if ('({['.includes(char)) stack.push(char);
        else if (char in pairs) expect(stack.pop()).toBe(pairs[char]);
      }
      expect(stack).toEqual([]);
    }
  });
  it('does not emit reserved WGSL identifiers in exported shaders', () => {
    const shaders = [...Object.values(kernels), PARTICLE_SHADER, LINE_SHADER].filter((value): value is string => typeof value === 'string');
    const reserved = /\b(meta|self|super|final|match|macro|typedef|virtual|yield|await|async)\b/g;
    for (const shader of shaders) expect(shader).not.toMatch(reserved);
  });
  it('retains GPU startup after JS default rules and activates GPU on a later DSL preset', async () => {
    const { adapter } = mockDevice();
    let resolveAdapter!: (value: typeof adapter) => void;
    vi.stubGlobal('navigator', { gpu: { requestAdapter: () => new Promise<typeof adapter>(resolve => { resolveAdapter = resolve; }) } });
    vi.stubGlobal('window', {});
    const client = new SimClient({ count: 4, computeBackend: 'webgpu' });
    client.setRules(defaultWorkspace().rules);
    expect(client.getGpuAccelerator()).toBeNull();
    resolveAdapter(adapter);
    await vi.waitFor(() => expect(adapter.requestDevice).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 0));
    const dsl = PRESETS.find(p => p.id === 'dsl-boids')!;
    client.loadPreset({ ...dsl, config: { ...dsl.config, count: 16, computeBackend: 'webgpu' } });
    await vi.waitFor(() => expect(client.getGpuAccelerator()).not.toBeNull());
    expect(client.getState().snapshot?.activeBackend).toBe('webgpu');
    expect(client.getState().snapshot?.count).toBe(16);
    client.setConfig({ count: 4 });
    expect(client.getState().snapshot?.count).toBe(4);
    client.dispose();
  });
  it('switches DSL GPU to JS CPU and back to DSL GPU while reporting VSync FPS', async () => {
    const { device } = mockDevice();
    vi.stubGlobal('window', {});
    let nextHandle = 0; const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { const id=++nextHandle;frames.set(id,cb);return id; });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
    const client = new SimClient({ count: 4, computeBackend: 'webgpu' });
    await vi.waitFor(() => expect(client.getGpuAccelerator()).not.toBeNull());
    const dsl = PRESETS.find(p => p.id === 'dsl-thomas-labyrinth')!;
    const js = PRESETS.find(p => p.id === 'boids-flocking')!;
    client.loadPreset({ ...dsl, config: { ...dsl.config, count: 4, computeBackend: 'webgpu' } });
    expect(client.getGpuAccelerator()).not.toBeNull();
    await vi.waitFor(() => expect(device.queue.submit).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 0));
    client.loadPreset({ ...js, config: { ...js.config, count: 4, computeBackend: 'cpu' } });
    expect(client.getGpuAccelerator()).toBeNull();
    const beforeDslSubmit = device.queue.submit.mock.calls.length;
    client.loadPreset({ ...dsl, config: { ...dsl.config, count: 4, computeBackend: 'webgpu' } });
    expect(client.getGpuAccelerator()).not.toBeNull();
    await vi.waitFor(() => expect(device.queue.submit.mock.calls.length).toBeGreaterThan(beforeDslSubmit));
    client.setPlaying(true);
    const base=performance.now();for (let elapsed=0; elapsed<=128; elapsed+=16) { const item=frames.entries().next().value as [number,FrameRequestCallback] | undefined; if(!item)break;frames.delete(item[0]);item[1](base+elapsed);await Promise.resolve(); }
    expect(client.getState().snapshot?.fps).toBeGreaterThan(0);
    client.dispose();
  });
  it('keeps WebGPU active when the first RAF overlaps slow seed compilation', async () => {
    const { device } = mockDevice();
    (device as any).createComputePipelineAsync = vi.fn(async (descriptor: GPUComputePipelineDescriptor) => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return (device.createComputePipeline as any)(descriptor);
    });
    vi.stubGlobal('window', {});
    let nextHandle = 0; const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { const id = ++nextHandle; frames.set(id, cb); return id; });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
    const client = new SimClient({ count: 4, computeBackend: 'webgpu' });
    await vi.waitFor(() => expect(client.getGpuAccelerator()).not.toBeNull());
    const dsl = PRESETS.find(p => p.id === 'dsl-boids')!;
    client.setPlaying(true);
    client.loadPreset({ ...dsl, config: { ...dsl.config, count: 4, computeBackend: 'webgpu' } });
    const first = frames.entries().next().value as [number, FrameRequestCallback] | undefined;
    expect(first).toBeDefined();
    first![1](16);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(client.getState().snapshot?.activeBackend).toBe('webgpu');
    expect(client.getGpuAccelerator()).not.toBeNull();
    client.dispose();
  });

  it('remaps OpenGL clip depth and makes the line pipeline depth compatible', async () => {
    expect(PARTICLE_SHADER).toContain('clip.z = (clip.z + clip.w) * 0.5');
    expect(LINE_SHADER).toContain('clip.z = (clip.z + clip.w) * 0.5');
    vi.stubGlobal('GPUBufferUsage', { UNIFORM: 64, COPY_DST: 8, VERTEX: 32 });
    vi.stubGlobal('GPUTextureUsage', { RENDER_ATTACHMENT: 16 });
    vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2 });
    const descriptors: GPURenderPipelineDescriptor[] = [];
    const device = { createBuffer: () => ({ destroy() {} }), createTexture: () => ({ createView: () => ({}), destroy() {} }),
      createShaderModule: ({ code }: { code: string }) => ({ code }), createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}), createRenderPipelineAsync: async (d: GPURenderPipelineDescriptor) => { descriptors.push(d); return { getBindGroupLayout: () => ({}) }; },
      createBindGroup: () => ({}), queue: { writeBuffer() {} } } as unknown as GPUDevice;
    vi.stubGlobal('navigator', { gpu: { getPreferredCanvasFormat: () => 'bgra8unorm' } });
    const canvas = { getContext: () => ({ configure() {}, getCurrentTexture: () => ({ createView: () => ({}) }) }) } as unknown as HTMLCanvasElement;
    const renderer = new WebGpuCanvasRenderer(canvas, { getDevice: () => device, getRenderBuffers: () => ({ posMass: {} as GPUBuffer, renderVisuals: {} as GPUBuffer }) } as WebGpuAccelerator, 2);
    await renderer.ready;
    expect(descriptors[1].depthStencil).toEqual({ format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less-equal' });
    renderer.dispose();
  });

  it('refreshes paused GPU state and metrics without advancing the simulation tick', async () => {
    const { map, dispatch } = mockDevice();
    const gpu = (await WebGpuAccelerator.tryCreate())!;
    const w = new SimulationWorld({ count: 4, initialSpeed: 0 }); w.setRules([rule('mem[0] += 1')]);
    const metrics = vi.fn();
    expect(await gpu.encodeStepOnly(w, metrics, false, true)).toBe(true);
    expect(w.tick).toBe(0); expect(metrics).toHaveBeenCalledOnce(); expect(map).toHaveBeenCalledWith(1, 0, 64);
    expect(dispatch).toHaveBeenCalledTimes(12);
  });

  it('direct frames avoid particle staging maps and sample only 64-byte metrics every 8 frames', async () => {
    const { device, map } = mockDevice();
    const gpu = (await WebGpuAccelerator.tryCreate())!;
    const w = new SimulationWorld({ count: 4, initialSpeed: 0 });
    w.setRules([rule('mem[0] += 1')]);
    for (let i = 0; i < 8; i++) expect(await gpu.encodeStepOnly(w)).toBe(true);
    expect(map).toHaveBeenCalledTimes(1);
    expect(map).toHaveBeenCalledWith(1, 0, 64);
    expect(device.queue.submit).toHaveBeenCalledTimes(8);
  });

  it('caches direct render and compute bind groups across steady-state frames', async () => {
    const { device } = mockDevice();
    const gpu = (await WebGpuAccelerator.tryCreate())!;
    const w = new SimulationWorld({ count: 4, initialSpeed: 0 });
    w.setRules([rule('mem[0] += 1')]);
    await gpu.encodeStepOnly(w);
    device.createBindGroup.mockClear();
    await gpu.encodeStepOnly(w);
    expect(device.createBindGroup).not.toHaveBeenCalled();
  });

  it('syncs live GPU state on demand for a CPU backend switch', async () => {
    const { map } = mockDevice();
    const gpu = (await WebGpuAccelerator.tryCreate())!;
    const w = new SimulationWorld({ count: 2, initialSpeed: 0 });
    w.setRules([rule('mem[0] += 1')]);
    await gpu.encodeStepOnly(w);
    await gpu.syncToHost(w);
    expect(map).toHaveBeenCalledWith(1, 0, 2 * 16 * 5);
    expect(Number.isFinite(w.store.posX[0])).toBe(true);
  });

  it('validates device limits, binds all resources, packs uniforms and commits mapped state once', async () => {
    const { adapter, device, buffers, dispatch, map, unmap } = mockDevice();
    adapter.limits.maxStorageBuffersPerShaderStage = 8;
    expect(await WebGpuAccelerator.tryCreate()).toBeNull();
    adapter.limits.maxStorageBuffersPerShaderStage = 10;
    const gpu = (await WebGpuAccelerator.tryCreate())!;
    expect(adapter.requestDevice).toHaveBeenCalledWith({ requiredLimits: { maxStorageBuffersPerShaderStage: 10 } });
    const w = new SimulationWorld({ count: 65, dim: 3, seed: 123, dt: 0.1, renderStyle: 'solid' });
    const motion = rule('param gain = 1; accel += vel * gain; mem[0] += 1');
    motion.scope = { mode: 'range', groupsMask: 5, rangeStart: 1, rangeEnd: 4 };
    motion.paramValues.gain = 3.5;
    w.setRules([motion, { ...rule('color = rgb(255,0,0)', 'color'), kind: 'color' }]);
    w.setSelection([2]);
    // Emulate the final shader outputs in the mapped staging buffer
    map.mockImplementation(async () => {
      const f = new Float32Array(buffers[11].buffer);
      f.set([10, 20, 30, 1]);
      f.set([1, 2, 3, 0], 65 * 4);
      f.set([7, 8, 9, 10], 65 * 8);
      f.set([0.25, 0.5, 0.75, 1.5, -1, 0, 0, 1], 65 * 12);
    });
    expect(await gpu.stepAndSync(w)).toBe(true);
    expect(dispatch.mock.calls.map(c => c[0])).toEqual([5, 2, 5, 1, 5, 2, 2, 2, 5, 2, 5, 1, 5, 2, 1, 1, 2]);
    expect(device.createComputePipeline).toHaveBeenCalledTimes(11);
    expect(device.pushErrorScope).not.toHaveBeenCalled();
    expect(device.popErrorScope).not.toHaveBeenCalled();
    expect(device.createBindGroup.mock.calls.map(([d]) => Array.from(d.entries).length)).toContain(11);
    expect(new Uint32Array(buffers[4].buffer)[2]).toBe(256);
    const uniforms = buffers.filter(b => b.length === 384);
    const ints = new Uint32Array(uniforms[1].buffer), floats = new Float32Array(uniforms[1].buffer);
    expect(Array.from(ints.slice(0, 8))).toEqual([65, 3, 0, 0, 3, 5, 1, 4]);
    expect(ints[20]).toBe(123);
    expect(floats[8]).toBeCloseTo(0.1);
    expect(floats[64]).toBe(3.5);
    const color = new Uint32Array(uniforms[2].buffer);
    expect(color[3]).toBe(1); expect(color[21]).toBe(1);
    expect(map).toHaveBeenCalledWith(1, 0, 65 * 80);
    expect(unmap).toHaveBeenCalledOnce();
    expect(w.buildSnapshot()).toMatchObject({ activeBackend: 'webgpu', tick: 1, backendNote: 'WebGPU 计算着色器加速中' });
    expect([w.store.posX[0], w.store.posY[0], w.store.posZ[0]]).toEqual([10, 20, 30]);
    expect([w.store.velX[0], w.store.velY[0], w.store.velZ[0]]).toEqual([1, 2, 3]);
    expect(Array.from(w.store.mem.slice(0, 4))).toEqual([7, 8, 9, 10]);
    expect([w.store.customR[0], w.store.customG[0], w.store.customB[0], w.store.scale[0]]).toEqual([0.25, 0.5, 0.75, 1.5]);
    expect(Array.from(w.store.hasCustomColor.slice(0, 2))).toEqual([1, 0]);
    w.updateRuleParams('motion', { gain: 9 });
    device.queue.writeBuffer.mockClear();
    await gpu.stepAndSync(w);
    expect(device.createComputePipeline).toHaveBeenCalledTimes(11);
    expect(device.createBindGroup).toHaveBeenCalledTimes(17);
    expect(device.queue.writeBuffer.mock.calls.every(([dst]) => dst.length === 384)).toBe(true);
    expect(floats[64]).toBe(9);
    w.setConfig({ computeBackend: 'cpu' });
    w.setRules([rule('mem[0] += 1; vel_delta += vec(2,0,0)')]);
    expect(await gpu.stepAndSync(w)).toBe(false);
    expect(w.tick).toBe(3);
    expect(w.store.mem[0]).toBe(8);
    expect(w.store.velX[0]).toBeCloseTo(3 * (1 - 0.04 * 0.1));
    w.clearSelection(); w.setConfig({ dim: 2, computeBackend: 'auto' }); w.reset();
    await gpu.stepAndSync(w);
    expect(new Uint32Array(buffers[4].buffer)[2]).toBe(0);
    expect(w.store.posZ[0]).toBe(0);
    expect(w.store.velZ[0]).toBe(0);
  });
  it('orders atomic grid links and rejects partial results when the shader budget expires', async () => {
    const { map, buffers, dispatch } = mockDevice();
    const gpu = (await WebGpuAccelerator.tryCreate())!;
    const w = new SimulationWorld({ count: 3, initialSpeed: 0 });
    w.setRules([rule('let nb = within(20); mem[0] += 1')]);
    const before = w.store.posX[0];
    map.mockImplementationOnce(async () => {
      const staging = new Float32Array(buffers[11].buffer);
      staging[0] = 123;
      staging[24] = 99;
      staging[39] = -1;
    });
    expect(await gpu.stepAndSync(w)).toBe(false);
    expect(dispatch.mock.calls.map(c => c[0])).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
    expect(w.store.posX[0]).toBe(before);
    expect(w.store.mem[0]).toBe(1);
    expect(w.buildSnapshot()).toMatchObject({ tick: 1, activeBackend: 'cpu', backendNote: 'WebGPU 循环超限 / CPU 运行' });
  });
  it('handles shader errors, failed maps, JS rules and device loss without double stepping', async () => {
    const { device, map, lose } = mockDevice();
    const gpu = (await WebGpuAccelerator.tryCreate())!;
    const w = new SimulationWorld({ count: 1 });
    const bad = rule('damp(2)');
    w.setRules([bad]);
    device.createShaderModule.mockImplementationOnce(({ code }) => ({
      code, getCompilationInfo: async () => ({ messages: [{ type: 'error' }] }),
    }));
    expect(await gpu.stepAndSync(w)).toBe(false);
    expect(await gpu.stepAndSync(w)).toBe(false);
    expect(device.createShaderModule).toHaveBeenCalledTimes(10);
    w.setRules([rule('mem[0] += 1')]);
    map.mockRejectedValueOnce(new Error('读取失败'));
    expect(await gpu.stepAndSync(w)).toBe(false);
    expect(w.store.mem[0]).toBe(1);
    w.setRules([{ ...rule('p.setMem(0, 2);'), language: 'js' }]);
    expect(await gpu.stepAndSync(w)).toBe(false);
    expect(w.buildSnapshot().backendNote).toContain('含 JS 规则');
    w.setRules([]); lose(); await Promise.resolve();
    expect(await gpu.stepAndSync(w)).toBe(false);
    expect(w.buildSnapshot()).toMatchObject({ activeBackend: 'cpu', tick: 5 });
    expect(device.queue.submit).toHaveBeenCalledOnce();
  });
  it('queues resets and manual steps while worker readback is pending', async () => {
    vi.resetModules();
    const { map } = mockDevice();
    let release!: () => void;
    map.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const frames: number[] = [];
    const scope = {
      onmessage: null as ((message: { data: MainToWorkerMsg }) => void) | null,
      postMessage(message: WorkerToMainMsg) { if (message.type === 'snapshot') frames.push(message.snapshot.tick); },
    };
    vi.stubGlobal('self', scope);
    await import('../src/worker/sim.worker');
    const send = (data: MainToWorkerMsg) => scope.onmessage!({ data });
    send({ type: 'init', config: { count: 2 }, rules: [], playing: false });
    send({ type: 'stepOnce' }); send({ type: 'reset' }); send({ type: 'stepOnce' });
    await vi.waitFor(() => expect(map).toHaveBeenCalledTimes(1));
    expect(frames).toEqual([0]);
    release();
    await vi.waitFor(() => expect(frames).toEqual([0, 1, 0, 1]));
  });
});
