import { afterEach, describe, expect, it, vi } from 'vitest';
import { InstancedMesh, Matrix4, MeshBasicMaterial, PerspectiveCamera, Quaternion, SphereGeometry, Vector3 } from 'three';
import { PRESETS } from '../src/presets/presets';
import { writeInstancePositions } from '../src/components/ViewportCanvas';
import type { RuleSpec } from '../src/engine/types';
import type { MainToWorkerMsg, WorkerToMainMsg } from '../src/worker/protocol';
import { findParticlesInScreenRect, SimClient } from '../src/worker/simClient';

const rule = (id = 'force'): RuleSpec => ({
  id, name: id, language: 'js', enabled: true,
  scope: { mode: 'all', groupsMask: 15, rangeStart: 0, rangeEnd: 0 },
  code: "p.addAccel(param('force', 12, 0, 100), 0, 0);", paramValues: {},
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('instance position matrices', () => {
  it.each([2, 3] as const)('writes non-degenerate translation matrices from zero buffers in %iD', (dim) => {
    const mesh = new InstancedMesh(new SphereGeometry(2.6, 10, 8), new MeshBasicMaterial(), 8);
    try {
      const matrixArray = mesh.instanceMatrix.array as Float32Array;
      // Explicitly recreate zero-initialized storage even when Three.js seeds identities.
      matrixArray.fill(0);
      expect(matrixArray.every((value) => value === 0)).toBe(true);
      const positions = new Float32Array([12, -7, 9, -4, 5, -11, 0, 0, 3]);
      const count = positions.length / 3;
      expect(writeInstancePositions(matrixArray, positions, count, dim)).toBe(count);
      const mat = new Matrix4();
      const position = new Vector3(), rotation = new Quaternion(), scale = new Vector3();
      for (let id = 0; id < count; id++) {
        const p = id * 3;
        mesh.getMatrixAt(id, mat);
        expect(mat.determinant()).toBe(1);
        expect(mat.elements[15]).toBe(1);
        expect(mat.elements).toEqual([
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0,
          positions[p], positions[p + 1], dim === 2 ? 0 : positions[p + 2], 1,
        ]);
        mat.decompose(position, rotation, scale);
        expect(position.toArray()).toEqual([positions[p], positions[p + 1], dim === 2 ? 0 : positions[p + 2]]);
        expect(scale.toArray()).toEqual([1, 1, 1]);
        expect(rotation.toArray()).toEqual([0, 0, 0, 1]);
      }
      expect(matrixArray.subarray(count * 16).every((value) => value === 0)).toBe(true);
    } finally {
      mesh.geometry.dispose(); mesh.material.dispose(); mesh.dispose();
    }
  });

  it('overwrites stale rotation, scale, perspective and depth entries on repeated updates', () => {
    const matrixArray = new Float32Array(16).fill(7);
    const positions = new Float32Array([4, -5, 6]);
    expect(writeInstancePositions(matrixArray, positions, 1, 3)).toBe(1);
    expect(Array.from(matrixArray)).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, -5, 6, 1]);
    expect(writeInstancePositions(matrixArray, positions, 1, 2)).toBe(1);
    expect(Array.from(matrixArray)).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, -5, 0, 1]);
  });

  it.each([
    { count: -2, matrixLength: 32, positionsLength: 6, expected: 0 },
    { count: 0, matrixLength: 32, positionsLength: 6, expected: 0 },
    { count: 1.9, matrixLength: 32, positionsLength: 6, expected: 1 },
    { count: 8, matrixLength: 31, positionsLength: 6, expected: 1 },
    { count: 8, matrixLength: 128, positionsLength: 5, expected: 1 },
    { count: 8, matrixLength: 128, positionsLength: 6, expected: 2 },
    { count: 8, matrixLength: 15, positionsLength: 6, expected: 0 },
    { count: 8, matrixLength: 32, positionsLength: 2, expected: 0 },
    { count: 8, matrixLength: 0, positionsLength: 6, expected: 0 },
    { count: 8, matrixLength: 32, positionsLength: 0, expected: 0 },
  ])('bounds writes to complete instances for $count / $matrixLength / $positionsLength', ({ count, matrixLength, positionsLength, expected }) => {
    const matrixArray = new Float32Array(matrixLength).fill(7);
    const positions = new Float32Array(positionsLength).fill(2);
    expect(writeInstancePositions(matrixArray, positions, count, 3)).toBe(expected);
    for (let id = 0; id < expected; id++) {
      expect(Array.from(matrixArray.subarray(id * 16, (id + 1) * 16)))
        .toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 2, 2, 1]);
    }
    expect(matrixArray.subarray(expected * 16).every((value) => value === 7)).toBe(true);
  });
});

describe('screen-space selection', () => {
  it('normalizes reversed corners and forces the XY plane in 2D', () => {
    const project = vi.fn((x: number, y: number, z: number) => ({ sx: x, sy: y + z, visible: true }));
    expect(findParticlesInScreenRect(new Float32Array([2, 3, 90, 8, 9, 90, 11, 0, 90]), 3, 2, project,
      { minX: 8, minY: 9, maxX: 2, maxY: 3 })).toEqual([0, 1]);
    expect(project.mock.calls.every(([, , z]) => z === 0)).toBe(true);
  });
  it('projects depth and excludes particles behind a perspective camera', () => {
    const camera = new PerspectiveCamera(60, 1, 0.1, 100);
    camera.updateMatrixWorld();
    const p = new Vector3();
    const project = (x: number, y: number, z: number) => {
      p.set(x, y, z).project(camera);
      return { sx: (p.x + 1) * 50, sy: (1 - p.y) * 50, visible: z < 0 && p.z >= -1 && p.z <= 1 };
    };
    expect(findParticlesInScreenRect(new Float32Array([0, 0, -5, 0, 0, 5, 20, 0, -5]), 3, 3,
      project, { minX: 40, minY: 40, maxX: 60, maxY: 60 })).toEqual([0]);
  });
  it('handles empty, degenerate, non-finite and truncated inputs', () => {
    const project = () => ({ sx: 0, sy: 0, visible: true });
    const rect = { minX: -1, minY: -1, maxX: 1, maxY: 1 };
    expect(findParticlesInScreenRect(new Float32Array(), 0, 2, project, rect)).toEqual([]);
    expect(findParticlesInScreenRect(new Float32Array([0, 0, 0]), 1, 2, project, { ...rect, maxX: -1 })).toEqual([]);
    expect(findParticlesInScreenRect(new Float32Array([0, 0, 0]), 1, 2, project, { ...rect, maxY: -1 })).toEqual([]);
    expect(findParticlesInScreenRect(new Float32Array([0, 0, 0]), 1, 2, project, { ...rect, maxX: NaN })).toEqual([]);
    expect(findParticlesInScreenRect(new Float32Array([0, 0, 0]), 8, 3, project, rect)).toEqual([0]);
    expect(findParticlesInScreenRect(new Float32Array([0, 0, 0]), 1, 3,
      () => ({ sx: NaN, sy: 0, visible: true }), rect)).toEqual([]);
  });
});

describe('SimClient synchronous fallback', () => {
  it('supports the entire paused lifecycle without a browser', () => {
    vi.stubGlobal('Worker', undefined);
    const client = new SimClient({ count: 8, initialSpeed: 0 });
    const listener = vi.fn();
    const unsubscribe = client.subscribe(listener);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(client.getState().snapshot?.tick).toBe(0);
    client.loadPreset({ ...PRESETS[0], config: { ...PRESETS[0].config, count: 8 } });
    expect(client.getState().rules[0].id).toBe('boids-separation');
    client.setRules([rule()]);
    expect(client.getState().paramSpecs.force[0].key).toBe('force');
    client.updateRuleParams('force', { force: 24 });
    expect(client.getState().rules[0].paramValues.force).toBe(24);
    const before = client.getState().snapshot!;
    client.stepOnce();
    expect(client.getState().snapshot!.tick).toBe(before.tick + 1);
    expect(client.getState().snapshot!.positions).not.toEqual(before.positions);
    client.selectParticles([0, 2, -1, 500, 0], false);
    expect(client.getState().snapshot!.selectedCount).toBe(2);
    const selectedColors = client.getState().snapshot!.colors.slice();
    client.selectParticles([3], true);
    expect(client.getState().snapshot!.selectedCount).toBe(3);
    client.clearSelection();
    expect(client.getState().snapshot!.selectedCount).toBe(0);
    expect(client.getState().snapshot!.colors).not.toEqual(selectedColors);
    client.setConfig({ dim: 3 });
    expect(client.getState().config.dim).toBe(3);
    expect(client.getState().snapshot!.positions.some((v, i) => i % 3 === 2 && v !== 0)).toBe(true);
    client.setRules([{ ...rule(), code: 'p.invalid();' }]);
    expect(client.getState().snapshot!.diagnostics.force).toBeTruthy();
    client.reset();
    expect(client.getState().snapshot!.tick).toBe(0);
    unsubscribe();
    const calls = listener.mock.calls.length;
    client.stepOnce();
    expect(listener).toHaveBeenCalledTimes(calls);
    client.dispose();
    const final = client.getState();
    client.stepOnce(); client.setPlaying(true); client.reset(); client.dispose();
    expect(client.getState()).toEqual(final);
  });
  it('reloads preset defaults without mutating presets or leaking prior parameter overrides', () => {
    vi.stubGlobal('Worker', undefined);
    const client = new SimClient({ count: 1, initialSpeed: 0, damping: 0 });
    const preset = { ...PRESETS[0], config: { count: 1 }, rules: [rule()] };
    const original = structuredClone(preset);
    client.loadPreset(preset);
    client.updateRuleParams('force', { force: 100 });
    client.stepOnce();
    client.selectParticles([0], false);
    client.setConfig({ dim: 3 });
    client.loadPreset(preset);
    expect(client.getState().config.dim).toBe(3);
    expect(client.getState().rules[0].paramValues).toEqual({});
    expect(client.getState().snapshot!.tick).toBe(0);
    expect(client.getState().snapshot!.selectedCount).toBe(0);
    const start = client.getState().snapshot!.positions[0];
    client.stepOnce();
    expect(client.getState().snapshot!.positions[0] - start).toBeCloseTo(12 / 3600, 4);
    expect(preset).toEqual(original);
    client.dispose();
  });
  it('plays with a measured frame rate and cancels timers on pause/dispose', () => {
    vi.stubGlobal('Worker', undefined); vi.useFakeTimers();
    const client = new SimClient({ count: 2 });
    client.togglePlaying();
    vi.advanceTimersByTime(65);
    expect(client.getState().snapshot!.tick).toBeGreaterThanOrEqual(3);
    expect(client.getState().snapshot!.fps).toBeGreaterThan(0);
    client.setPlaying(false);
    const tick = client.getState().snapshot!.tick;
    vi.advanceTimersByTime(1000);
    expect(client.getState().snapshot!.tick).toBe(tick);
    client.togglePlaying(); client.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// The bridge is exercised with a controllable Worker, never a real hung thread.
class ControlledWorker {
  static instances: ControlledWorker[] = [];
  onmessage: ((event: MessageEvent<WorkerToMainMsg>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  messages: MainToWorkerMsg[] = [];
  terminate = vi.fn();
  constructor(readonly url: URL, readonly options: WorkerOptions) { ControlledWorker.instances.push(this); }
  postMessage(message: MainToWorkerMsg) { this.messages.push(structuredClone(message)); }
  reply(message: WorkerToMainMsg) { this.onmessage?.({ data: message } as MessageEvent<typeof message>); }
}

async function snapshotMessage() {
  const { SimulationWorld } = await import('../src/engine/world');
  const world = new SimulationWorld({ count: 2 });
  return { type: 'snapshot' as const, snapshot: world.buildSnapshot(), config: world.getConfig(), paramSpecs: world.getCompiledParamSpecs() };
}

describe('Worker watchdog and protocol', () => {
  it('pauses sustained slow snapshots without restarting the worker or counting hidden time', async () => {
    vi.useFakeTimers(); ControlledWorker.instances = []; vi.stubGlobal('Worker', ControlledWorker);
    const visibility = { hidden: true };
    vi.stubGlobal('document', visibility);
    const client = new SimClient({ count: 2 });
    const worker = ControlledWorker.instances[0], message = await snapshotMessage();
    const frame = () => {
      vi.advanceTimersByTime(250);
      message.snapshot.tick++;
      worker.reply(message);
    };
    try {
      client.setPlaying(true);
      for (let i = 0; i < 14; i++) frame();
      expect(client.getState().playing).toBe(true);
      visibility.hidden = false;
      for (let i = 0; i < 10; i++) frame();
      expect(client.getState().playing).toBe(true);
      frame();
      expect(client.getState()).toMatchObject({ playing: false, snapshot: { tick: 25 } });
      expect(client.getState().overloadAlert).toContain('4 FPS');
      expect(worker.messages.at(-1)).toEqual({ type: 'setPlaying', playing: false });
      expect(worker.terminate).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { client.dispose(); }
  });

  it('transfers snapshot arrays using structured clone', async () => {
    const message = await snapshotMessage();
    const received = structuredClone(message, { transfer: [message.snapshot.positions.buffer, message.snapshot.colors.buffer, message.snapshot.scales.buffer] });
    expect(message.snapshot.positions.byteLength).toBe(0);
    expect(message.snapshot.colors.byteLength).toBe(0);
    expect(message.snapshot.scales.byteLength).toBe(0);
    expect(received.snapshot.scales.length).toBe(2);
    expect(received.snapshot.positions.length).toBe(6);
    expect(received.config.count).toBe(2);
  });
  it('recovers at 800ms, disables the most recently edited enabled rule and preserves state', async () => {
    vi.useFakeTimers(); ControlledWorker.instances = []; vi.stubGlobal('Worker', ControlledWorker);
    const client = new SimClient({ count: 2 });
    const first = ControlledWorker.instances[0];
    expect(first.options).toEqual({ type: 'module' });
    expect(first.url.pathname).toMatch(/sim\.worker\.ts$/);
    first.reply(await snapshotMessage());
    const listener = vi.fn(); client.subscribe(listener);
    client.setRules([rule('edited'), rule('unchanged')]);
    first.reply({ type: 'rulesMeta', paramSpecs: {}, diagnostics: {} });
    client.updateRuleParams('edited', { force: 60 });
    client.setRules([{ ...rule('edited'), code: rule('edited').code + '\np.damp(0.1);' },
      { ...rule('unchanged'), scope: { rangeEnd: 0, rangeStart: 0, groupsMask: 15, mode: 'all' } }]);
    client.selectParticles([1], false); client.setConfig({ dim: 3 });
    client.setPlaying(true);
    vi.advanceTimersByTime(799);
    expect(ControlledWorker.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    const second = ControlledWorker.instances[1];
    expect(first.terminate).toHaveBeenCalledOnce();
    expect(client.getState().rules.map(r => [r.id, r.enabled])).toEqual([['edited', false], ['unchanged', true]]);
    expect(client.getState().snapshot!.diagnostics.edited).toBe('[TIMEOUT] 规则执行超时 / 已自动重启工作线程并停用该规则');
    expect(listener.mock.lastCall![0].rules[0].enabled).toBe(false);
    expect(second.messages[0]).toMatchObject({ type: 'init', config: { count: 2, dim: 3 }, playing: true,
      rules: [{ id: 'edited', enabled: false, code: '', paramValues: { force: 60 } }, { id: 'unchanged', enabled: true }] });
    expect(client.getState().rules[0].code).toContain('p.damp(0.1)');
    expect(second.messages[1]).toEqual({ type: 'setSelection', ids: [1], additive: false });
    second.reply(await snapshotMessage());
    expect(client.getState().snapshot!.diagnostics.edited).toContain('[TIMEOUT]');
    client.updateRuleParams('edited', { force: 30 });
    second.reply({ type: 'rulesMeta', paramSpecs: {}, diagnostics: {} });
    expect(client.getState().snapshot!.diagnostics.edited).toContain('[TIMEOUT]');
    const current = client.getState().snapshot;
    first.reply({ ...(await snapshotMessage()), snapshot: { ...(await snapshotMessage()).snapshot, tick: 999 } });
    expect(client.getState().snapshot).toBe(current);
    client.dispose();
    expect(second.terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('guards paused steps/rule edits, but never times out an idle paused client', async () => {
    vi.useFakeTimers(); ControlledWorker.instances = []; vi.stubGlobal('Worker', ControlledWorker);
    const client = new SimClient({ count: 2 });
    ControlledWorker.instances[0].reply(await snapshotMessage());
    vi.advanceTimersByTime(10000);
    expect(ControlledWorker.instances).toHaveLength(1);
    client.setRules([rule()]);
    vi.advanceTimersByTime(800);
    expect(ControlledWorker.instances).toHaveLength(2);
    ControlledWorker.instances[1].reply(await snapshotMessage());
    vi.advanceTimersByTime(1600);
    expect(ControlledWorker.instances).toHaveLength(2);
    client.stepOnce(); vi.advanceTimersByTime(800);
    expect(ControlledWorker.instances).toHaveLength(3);
    client.dispose();
  });
  it('uses message liveness rather than send frequency and clears diagnostics on a corrected rule', async () => {
    vi.useFakeTimers(); ControlledWorker.instances = []; vi.stubGlobal('Worker', ControlledWorker);
    const client = new SimClient({ count: 2 });
    const first = ControlledWorker.instances[0]; first.reply(await snapshotMessage());
    client.setRules([rule()]);
    vi.advanceTimersByTime(500); client.stepOnce(); vi.advanceTimersByTime(300);
    expect(ControlledWorker.instances).toHaveLength(2);
    const second = ControlledWorker.instances[1]; second.reply(await snapshotMessage());
    client.setRules([{ ...rule(), code: 'p.addAccel(0, 1, 0);' }]);
    second.reply({ type: 'rulesMeta', paramSpecs: {}, diagnostics: {} });
    expect(client.getState().snapshot!.diagnostics).toEqual({});
    client.setPlaying(true); vi.advanceTimersByTime(700); second.reply(await snapshotMessage());
    vi.advanceTimersByTime(700);
    expect(ControlledWorker.instances).toHaveLength(2);
    client.setPlaying(false); vi.advanceTimersByTime(1000);
    expect(ControlledWorker.instances).toHaveLength(2);
    client.dispose();
  });
  it('does not let an older queued snapshot cancel a pending paused rule edit', async () => {
    vi.useFakeTimers(); ControlledWorker.instances = []; vi.stubGlobal('Worker', ControlledWorker);
    const client = new SimClient({ count: 2 });
    const first = ControlledWorker.instances[0]; first.reply(await snapshotMessage());
    client.setRules([rule()]);
    vi.advanceTimersByTime(500);
    first.reply(await snapshotMessage());
    vi.advanceTimersByTime(799);
    expect(ControlledWorker.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(ControlledWorker.instances).toHaveLength(2);
    client.dispose();
  });
  it('falls back synchronously if Worker construction throws and protects cached editable state', () => {
    vi.stubGlobal('Worker', class { constructor() { throw new Error('Unavailable'); } });
    const client = new SimClient({ count: 2 });
    const source = [rule()]; client.setRules(source); source[0].code = 'broken';
    const state = client.getState(); state.config.bounds.halfW = 1; state.rules[0].paramValues.force = 999;
    expect(client.getState().config.bounds.halfW).toBe(320);
    expect(client.getState().rules[0].paramValues.force).toBeUndefined();
    expect(client.getState().rules[0].code).toBe(rule().code);
    client.dispose();
  });
});

describe('simulation worker message handling', () => {
  it('posts transferable paused snapshots and immediate rule metadata for all commands', async () => {
    vi.useFakeTimers(); vi.resetModules();
    const scope = {
      onmessage: null as ((event: MessageEvent<MainToWorkerMsg>) => void) | null,
      postMessage: vi.fn(),
    };
    vi.stubGlobal('self', scope);
    await import('../src/worker/sim.worker');
    const send = (data: MainToWorkerMsg) => scope.onmessage!({ data } as MessageEvent<typeof data>);
    const latest = () => scope.postMessage.mock.lastCall![0] as WorkerToMainMsg;
    send({ type: 'init', config: { count: 2, initialSpeed: 0 }, rules: [], playing: false });
    expect(latest().type).toBe('snapshot');
    const initial = latest();
    if (initial.type !== 'snapshot') throw new Error('Expected initial snapshot');
    expect(scope.postMessage.mock.lastCall![1]).toEqual([initial.snapshot.positions.buffer, initial.snapshot.colors.buffer, initial.snapshot.scales.buffer]);
    send({ type: 'setRules', rules: [rule()] });
    expect(scope.postMessage.mock.calls.at(-2)![0].type).toBe('rulesMeta');
    expect(latest()).toMatchObject({ type: 'snapshot', paramSpecs: { force: [{ key: 'force' }] } });
    send({ type: 'updateRuleParams', ruleId: 'force', values: { force: 50 } });
    expect(scope.postMessage.mock.calls.at(-2)![0].type).toBe('rulesMeta');
    expect(latest().type).toBe('snapshot');
    send({ type: 'stepOnce', substeps: 3 });
    expect(latest()).toMatchObject({ type: 'snapshot', snapshot: { tick: 3 } });
    send({ type: 'setSelection', ids: [0], additive: false });
    expect(latest()).toMatchObject({ type: 'snapshot', snapshot: { selectedCount: 1 } });
    send({ type: 'clearSelection' });
    expect(latest()).toMatchObject({ type: 'snapshot', snapshot: { selectedCount: 0 } });
    send({ type: 'setConfig', config: { dim: 3 } });
    expect(latest()).toMatchObject({ type: 'snapshot', config: { dim: 3 }, snapshot: { dim: 3 } });
    send({ type: 'reset' });
    expect(latest()).toMatchObject({ type: 'snapshot', snapshot: { tick: 0 } });
    send({ type: 'stepOnce', substeps: -1 });
    expect(latest()).toMatchObject({ type: 'error' });
    send({ type: 'setPlaying', playing: true });
    send({ type: 'setPlaying', playing: true });
    expect(vi.getTimerCount()).toBe(1);
    const posts = scope.postMessage.mock.calls.length;
    send({ type: 'setRules', rules: [rule()] });
    expect(scope.postMessage.mock.calls).toHaveLength(posts + 1);
    expect(latest().type).toBe('rulesMeta');
    vi.advanceTimersByTime(65);
    const frame = latest();
    if (frame.type !== 'snapshot') throw new Error('Expected playing snapshot');
    expect(frame.snapshot.tick).toBeGreaterThanOrEqual(3);
    expect(frame.snapshot.fps).toBeGreaterThan(0);
    send({ type: 'setPlaying', playing: false });
    expect(vi.getTimerCount()).toBe(0);
    const stopped = scope.postMessage.mock.calls.length;
    vi.advanceTimersByTime(1000);
    expect(scope.postMessage.mock.calls).toHaveLength(stopped);
  });
});


describe('configurable simulation cadence', () => {
  it('uses the requested frequency, reschedules edits and preserves idle pause behavior locally', () => {
    vi.useFakeTimers(); vi.stubGlobal('Worker', undefined);
    const client = new SimClient({ count: 2, ticksPerSecond: 12 });
    try {
      client.setPlaying(true); vi.advanceTimersByTime(82); expect(client.getState().snapshot!.tick).toBe(0);
      vi.advanceTimersByTime(1); expect(client.getState().snapshot!.tick).toBe(1);
      vi.advanceTimersByTime(83 * 2); expect(client.getState().snapshot!.tick).toBe(3);
      client.setConfig({ ticksPerSecond: 1 }); vi.advanceTimersByTime(999); expect(client.getState().snapshot!.tick).toBe(3);
      vi.advanceTimersByTime(1); expect(client.getState().snapshot!.tick).toBe(4);
      client.setConfig({ ticksPerSecond: 120 }); vi.advanceTimersByTime(16); expect(client.getState().snapshot!.tick).toBe(6);
      client.setPlaying(false); vi.advanceTimersByTime(10000); expect(client.getState().snapshot!.tick).toBe(6);
    } finally { client.dispose(); }
    expect(vi.getTimerCount()).toBe(0);
  });
  it('does not mistake a valid 1 Hz worker for a hung rule', async () => {
    vi.useFakeTimers(); ControlledWorker.instances = []; vi.stubGlobal('Worker', ControlledWorker);
    const client = new SimClient({ count: 2, ticksPerSecond: 1 }), worker = ControlledWorker.instances[0];
    const message = await snapshotMessage(); message.config.ticksPerSecond = 1;
    worker.reply(message); client.setPlaying(true);
    try {
      for (let i = 0; i < 5; i++) { vi.advanceTimersByTime(1000); worker.reply(message); }
      expect(ControlledWorker.instances).toHaveLength(1); expect(client.getState().snapshot!.diagnostics).toEqual({});
      vi.advanceTimersByTime(2200); expect(ControlledWorker.instances).toHaveLength(2);
    } finally { client.dispose(); }
  });
  it('paces real worker callbacks at 12 Hz and reschedules a live frequency change', async () => {
    vi.useFakeTimers(); vi.resetModules();
    const scope = { onmessage: null as ((event: MessageEvent<MainToWorkerMsg>) => void) | null, postMessage: vi.fn() };
    vi.stubGlobal('self', scope); await import('../src/worker/sim.worker');
    const send = (data: MainToWorkerMsg) => scope.onmessage!({ data } as MessageEvent<typeof data>);
    const tick = () => (scope.postMessage.mock.lastCall![0] as Extract<WorkerToMainMsg, { type: 'snapshot' }>).snapshot.tick;
    send({ type: 'init', config: { count: 2, ticksPerSecond: 12 }, rules: [], playing: true });
    try {
      vi.advanceTimersByTime(82); expect(tick()).toBe(0); vi.advanceTimersByTime(1); expect(tick()).toBe(1);
      send({ type: 'setConfig', config: { ticksPerSecond: 1 } });
      vi.advanceTimersByTime(999); expect(tick()).toBe(1); vi.advanceTimersByTime(1); expect(tick()).toBe(2);
    } finally { send({ type: 'setPlaying', playing: false }); }
    expect(vi.getTimerCount()).toBe(0);
  });
});
