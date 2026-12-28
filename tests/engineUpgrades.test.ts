import { describe, expect, it } from 'vitest';
import { DEFAULT_GROUPS, GROUP_PALETTE, type GroupSpec, type RuleKind, type RuleSpec } from '../src/engine/types';
import { SimulationWorld } from '../src/engine/world';
import { ParticleStore, mulberry32 } from '../src/engine/particleStore';
import { NeighborBuffer, SpatialHashGrid } from '../src/engine/spatialGrid';
import { allocateGroupCounts } from '../src/engine/groups';
import { computeEmergenceMetrics, encodeInstanceColors } from '../src/engine/metrics';
import { writeInstancePositions } from '../src/components/ViewportCanvas';
import { NEW_COLOR_RULE_CODE } from '../src/components/RuleWorkbench';
import { JsRuleCompiler } from '../src/rules/jsCompiler';

const bounds = { halfW: 320, halfH: 320, halfD: 320 };
const groups = (weights: number[]): GroupSpec[] => weights.map((ratio, i) => ({ name: `G${i} 测试组`, color: GROUP_PALETTE[i], ratio }));
const rule = (code: string, id = 'test', kind: RuleKind = 'motion'): RuleSpec => ({
  id, name: '测试规则', code, kind, enabled: true, language: 'js', paramValues: {},
  scope: { mode: 'all', groupsMask: 255, rangeStart: 0, rangeEnd: 0 },
});
const active = (array: Float32Array, count: number) => Array.from(array.subarray(0, count));

describe('dynamic particle groups', () => {
  it('defaults to a single group and clones config groups across callers', () => {
    const w = new SimulationWorld({ count: 20 });
    expect(w.getConfig().groups).toEqual([{ name: 'G0 主群', color: '#38bdf8', ratio: 100 }]);
    expect(w.store.group.every(g => g === 0)).toBe(true);
    const config = w.getConfig(); config.groups[0].ratio = 0; config.groups.push(...groups([1]));
    expect(w.getConfig().groups).toEqual(DEFAULT_GROUPS);
    expect(w.getConfig()).toMatchObject({ spawnLayout: 'random', ticksPerSecond: 60 });
  });
  it.each([
    [11, [1, 1, 1], [4, 4, 3]], [7, [0, 0, 0], [3, 2, 2]], [100, [85, 15], [85, 15]],
    [3, [0, 1, 0, 2], [0, 1, 0, 2]], [13, Array(8).fill(1), [2, 2, 2, 2, 2, 1, 1, 1]],
    [11, [1e308, 1e308], [6, 5]],
  ])('allocates exact largest-remainder counts %j / %j', (count, weights, expected) => {
    const spec = groups(weights as number[]), n = count as number;
    expect(allocateGroupCounts(n, spec)).toEqual(expected);
    const store = new ParticleStore(100); store.count = n; store.assignGroups(spec, 42);
    expect(spec.map((_, g) => Array.from(store.group.subarray(0, n)).filter(x => x === g).length)).toEqual(expected);
  });
  it.each(['random', 'grid', 'dam'] as const)('mixes groups reproducibly without a spatial assignment bias in %s', spawnLayout => {
    const a = new ParticleStore(256), b = new ParticleStore(256), spec = groups([1, 1, 1, 1, 1, 1, 1, 1]);
    a.resetSeeded(256, 29, 2, bounds, 20, spec, spawnLayout); b.resetSeeded(256, 29, 2, bounds, 20, spec, spawnLayout);
    expect(a.group).toEqual(b.group);
    expect(new Set(a.group.subarray(0, 32)).size).toBe(8);
    const before = [a.posX.slice(), a.posY.slice(), a.velX.slice(), a.velY.slice(), a.mem.slice()];
    a.group[255] = 7; a.count = 255; a.assignGroups(groups([85, 15]), 77);
    expect(a.group[255]).toBe(7);
    expect([a.posX, a.posY, a.velX, a.velY, a.mem]).toEqual(before);
  });
  it('changes live groups without resetting physics, selection, memory or time', () => {
    const w = new SimulationWorld({ count: 101 }); w.step(3); w.store.mem[0] = 17; w.setSelection([8]);
    const before = w.buildSnapshot(), velocity = w.store.velX.slice();
    const spec = groups([1, 0, 1, 0, 1, 0, 1, 1]); w.setConfig({ groups: spec }); spec[0].ratio = 999;
    expect(w.buildSnapshot().positions).toEqual(before.positions); expect(w.store.velX).toEqual(velocity);
    expect(w.tick).toBe(3); expect(w.store.mem[0]).toBe(17); expect(w.store.selected[8]).toBe(1);
    expect(w.getConfig().groups[0].ratio).toBe(1);
    expect(Array.from(w.store.group.subarray(0, 101))).toContain(7);
  });
  it('finds high groups with default and explicit masks in both query APIs and scope', () => {
    const w = new SimulationWorld({ count: 3, initialSpeed: 0, damping: 0 });
    w.store.posX.set([0, 1, 2]); w.store.posY.fill(0); w.store.group.set([0, 4, 7]);
    w.setRules([rule('const a = ctx.within(5); const b = ctx.nearest(2, 5, ctx.G7); p.setMem(0, a.count); p.setMem(1, b.count); p.setMem(2, ctx.ALL);'),
      { ...rule('p.addVel(2, 0);', 'high'), scope: { mode: 'groups', groupsMask: 128, rangeStart: 0, rangeEnd: 0 } }]);
    w.step(); expect(active(w.store.velX, 3)).toEqual([0, 0, 2]);
    expect(w.store.mem[0]).toBe(2); expect(w.store.mem[1]).toBe(1); expect(w.store.mem[2]).toBe(255);
  });
  it.each([[], groups(Array(9).fill(1)), groups([-1]), groups([NaN])].map(spec => ({ spec })))('rejects invalid group arrays atomically', ({ spec }) => {
    const w = new SimulationWorld({ count: 2 }), before = w.getConfig();
    expect(() => w.setConfig({ groups: spec })).toThrow(); expect(w.getConfig()).toEqual(before);
  });
});

describe('seeded lattice and dam layouts', () => {
  it.each([[2, 4096], [2, 729], [2, 1600], [3, 4096], [3, 729], [3, 1728]] as const)
    ('builds exact periodic Moore neighborhoods for every cell in %iD / %i', (dim, count) => {
      const s = new ParticleStore(count), grid = new SpatialHashGrid(count), nb = new NeighborBuffer(30);
      s.resetSeeded(count, 42, dim, bounds, 100, DEFAULT_GROUPS, 'grid');
      const side = Math.round(count ** (1 / dim)), pitch = 640 / side;
      expect(s.gridPitch).toBeCloseTo(pitch, 10);
      grid.build(s, 23, dim, 'wrap', bounds);
      const alive = mulberry32(42 ^ 0x27d4eb2d);
      for (let id = 0; id < count; id++) {
        expect(s.posX[id]).toBe(Math.fround(-320 + (id % side + 0.5) * pitch));
        grid.queryWithin(s, id, pitch * (dim === 2 ? 1.42 : 1.74), 30, 255, nb);
        expect(nb.count).toBe(dim === 2 ? 8 : 26);
        expect(s.mem[id * 4]).toBe(alive() < (dim === 2 ? 0.28 : 0.18) ? 1 : 0);
      }
      expect(s.nextMem).toEqual(s.mem); expect(s.velX.every(v => v === 0)).toBe(true);
      expect(s.velY.every(v => v === 0)).toBe(true); expect(s.velZ.every(v => v === 0)).toBe(true);
    });
  it.each([2, 3] as const)('centers a general regular lattice in %iD', dim => {
    const s = new ParticleStore(100), b = { halfW: 320, halfH: 200, halfD: 150 };
    s.resetSeeded(100, 12, dim, b, 40, DEFAULT_GROUPS, 'grid');
    for (const [axis, half] of [[s.posX, b.halfW], [s.posY, b.halfH], [s.posZ, b.halfD]] as const) {
      expect(axis.every(v => Math.abs(v) <= half)).toBe(true);
      const coords = [...new Set(axis)].sort((a, b) => a - b);
      for (let i = 1; i < coords.length; i++) expect(coords[i] - coords[i - 1]).toBeCloseTo(s.gridPitch, 4);
    }
  });
  it.each([2, 3] as const)('creates a reproducible zero-velocity dam block in %iD', dim => {
    const a = new ParticleStore(729), b = new ParticleStore(729);
    for (const s of [a, b]) s.resetSeeded(729, 56, dim, bounds, 80, DEFAULT_GROUPS, 'dam');
    expect(a.posX).toEqual(b.posX); expect(a.posY).toEqual(b.posY); expect(a.posZ).toEqual(b.posZ);
    expect(a.posX.every(v => v >= -320 * 0.88 && v <= -320 * 0.12)).toBe(true);
    expect(a.posY.every(v => v >= -320 * 0.88 && v <= 320 * 0.55)).toBe(true);
    expect(a.posZ.every(v => Math.abs(v) <= (dim === 3 ? 320 * 0.65 : 0))).toBe(true);
    expect(a.velX.every(v => v === 0)).toBe(true); expect(a.velY.every(v => v === 0)).toBe(true);
    expect(new Set(a.posX).size).toBeGreaterThan(100);
  });
  it('rebuilds grid dimension transitions, layout edits and bounds edits', () => {
    const w = new SimulationWorld({ count: 729, bounds, spawnLayout: 'grid' }); w.step(3);
    w.setConfig({ dim: 3 }); expect(w.tick).toBe(0); expect(new Set(w.store.posZ.subarray(0, 729)).size).toBe(9);
    w.step(); w.setConfig({ dim: 2 }); expect(w.tick).toBe(0); expect(w.store.posZ.every(v => v === 0)).toBe(true);
    expect(new Set(w.store.posX.subarray(0, 729)).size).toBe(27);
    w.setConfig({ bounds: { ...bounds, halfW: 270, halfH: 270 } }); expect(w.store.gridPitch).toBe(20);
    w.step(); w.setConfig({ spawnLayout: 'dam' }); expect(w.tick).toBe(0); expect(w.store.mem.every(v => v === 0)).toBe(true);
  });
  it('clears all custom outputs on reset including inactive capacity', () => {
    const s = new ParticleStore(8); s.customR.fill(1); s.customG.fill(1); s.customB.fill(1); s.scale.fill(3); s.hasCustomColor.fill(1);
    s.resetSeeded(4, 42, 2, bounds);
    expect(s.customR.every(v => v === 0)).toBe(true); expect(s.customG.every(v => v === 0)).toBe(true);
    expect(s.customB.every(v => v === 0)).toBe(true); expect(s.hasCustomColor.every(v => v === 0)).toBe(true);
    expect(s.scale.every(v => v === 1)).toBe(true);
  });
});

describe('global reductions and multi-pass memory', () => {
  it.each([2, 3] as const)('exposes snapshot centroids, mean velocity, group centers and lattice pitch in %iD', dim => {
    const w = new SimulationWorld({ count: 3, dim, initialSpeed: 0, damping: 0 });
    w.store.posX.set([0, 6, 12]); w.store.posY.set([3, 6, 9]); w.store.posZ.set([3, 6, 9]);
    w.store.velX.set([1, 2, 3]); w.store.group.set([0, 1, 1]);
    w.setRules([rule('p.setMem(0, ctx.center.x); p.setMem(1, ctx.center.z); p.setMem(2, ctx.groupCenter(1).x); p.setMem(3, ctx.meanVel.x);'),
      rule('if(p.id === 0) p.addVel(ctx.groupCenter(7).x, ctx.gridPitch);', 'extra')]);
    w.step(); expect(active(w.store.mem, 4)).toEqual([6, dim === 3 ? 6 : 0, 9, 2]);
    expect(w.store.velX[0]).toBe(7); expect(w.store.velY[0]).toBe(45); expect(w.getRuleDiagnostics()).toEqual({});
    const empty = new SimulationWorld({ count: 0 }); empty.ctx.prepareGlobals(2);
    expect(empty.ctx.center.len()).toBe(0); expect(empty.ctx.meanVel.len()).toBe(0); expect(empty.ctx.groupCenter(7).len()).toBe(0);
  });
  it('commits each motion pass and reads neighbor memory synchronously under reversal', () => {
    const a = new SimulationWorld({ count: 3, initialSpeed: 0, damping: 0 }), b = new SimulationWorld({ count: 3, initialSpeed: 0, damping: 0 });
    a.store.posX.set([-10, 0, 10]); b.store.posX.set([10, 0, -10]);
    for (const w of [a, b]) {
      w.store.posY.fill(0); w.store.mem[3] = 11;
      w.setRules([rule('p.setMem(0, p.x + 20);'), rule('const nb = ctx.within(30); let sum = p.getMem(0); for(let i=0;i<nb.count;i++) sum += nb.mem(i, 0); p.setMem(1, sum); p.setMem(0, p.getMem(0) + 1); p.addAccel(sum, 0);', 'pressure')]);
      w.step(); expect([w.store.mem[1], w.store.mem[5], w.store.mem[9]]).toEqual([60, 60, 60]);
      expect(w.store.mem[3]).toBe(11); expect(active(w.store.velX, 3)).toEqual([1, 1, 1]);
    }
    for (let i = 0; i < 3; i++) {
      expect(a.store.posX[i]).toBe(b.store.posX[2 - i]); expect(a.store.mem[i * 4]).toBe(b.store.mem[(2 - i) * 4]);
    }
  });
});

describe('visual outputs and paused display passes', () => {
  it.each([
    ['p.setColor(255, 128, -10)', [1, 128 / 255, 0]], ['p.setColor(0.1, 0.5, 1)', [0.1, 0.5, 1]],
    ['p.setRgb(300, 64, -1)', [1, 64 / 255, 0]], ['p.setHsl(-240, 1, 0.5)', [0, 1, 0]],
    ['p.setHsl(720, 1, 0.5)', [1, 0, 0]], ['p.setHsl(50, -1, 0.3)', [0.3, 0.3, 0.3]],
  ] as const)('encodes finite colors with %s', (code, expected) => {
    const w = new SimulationWorld({ count: 1, colorMode: 'rule' }); w.setRules([rule(code, 'color', 'color')]);
    const frame = w.buildSnapshot(); expected.forEach((value, i) => expect(frame.colors[i]).toBeCloseTo(value, 6));
    expect(w.store.hasCustomColor[0]).toBe(1); expect(w.tick).toBe(0);
  });
  it('rejects non-finite visual inputs and clamps visual scale without degenerate matrices', () => {
    const w = new SimulationWorld({ count: 1, colorMode: 'rule' });
    w.setRules([rule('p.setColor(NaN, 0, 0); p.setRgb(1, Infinity, 0); p.setHsl(1, 1, NaN); p.setScale(-100); p.setScale(Infinity);', 'color', 'color')]);
    const frame = w.buildSnapshot(); expect(w.store.hasCustomColor[0]).toBe(0); expect(frame.scales[0]).toBeCloseTo(0.08);
    const matrices = new Float32Array(16); writeInstancePositions(matrices, frame.positions, 1, 2, frame.scales);
    expect([matrices[0], matrices[5], matrices[10]]).toEqual([frame.scales[0], frame.scales[0], frame.scales[0]]); expect(matrices[15]).toBe(1);
    w.setRules([rule('p.setScale(9);', 'color', 'color')]); expect(w.buildSnapshot().scales[0]).toBe(3);
  });
  it('overlays paused display rules, hot-updates parameters, removes stale overrides and protects physics', () => {
    const w = new SimulationWorld({ count: 2, colorMode: 'rule', initialSpeed: 0 });
    w.setRules([rule('p.setRgb(0, 0, 255); p.setScale(0.5);'), rule("p.setRgb(param('red', 255, 0, 255), 0, 0); p.setScale(2); p.addVel(100, 0); p.setMem(0, 99);", 'display', 'color')]);
    w.step(); const first = w.buildSnapshot(); expect(first.colors[0]).toBe(1); expect(first.scales[0]).toBe(2);
    expect(w.store.velX[0]).toBe(0); expect(w.store.mem[0]).toBe(0);
    w.updateRuleParams('display', { red: 128 }); const second = w.buildSnapshot();
    expect(second.tick).toBe(first.tick); expect(second.positions).toEqual(first.positions); expect(second.colors[0]).toBeCloseTo(128 / 255);
    expect(w.buildSnapshot().colors).toEqual(second.colors);
    w.setRules([rule('p.setRgb(0, 0, 255); p.setScale(0.5);')]); const removed = w.buildSnapshot();
    expect(Array.from(removed.colors.slice(0, 3))).toEqual([0, 0, 1]); expect(removed.scales[0]).toBe(0.5);
    removed.scales[0] = 99; expect(w.buildSnapshot().scales[0]).toBe(0.5);
  });
  it('honors display scopes and group fallback, and reports color runtime faults', () => {
    const w = new SimulationWorld({ count: 2, groups: groups([1, 1]), colorMode: 'rule' }); w.store.group.set([0, 1]);
    const display = { ...rule('if(ctx.tick > 0) throw new Error("display fault"); p.setRgb(255, 0, 0);', 'display', 'color'),
      scope: { mode: 'groups' as const, groupsMask: 2, rangeStart: 0, rangeEnd: 0 } };
    w.setRules([display]); const frame = w.buildSnapshot();
    expect(frame.colors[0]).toBeCloseTo(0x38 / 255); expect(frame.colors[3]).toBe(1);
    w.step(); expect(w.buildSnapshot().diagnostics.display).toContain('[运行错误] display fault');
  });
  it('compiles the real ASCII color template with the public compiler', () => {
    expect(NEW_COLOR_RULE_CODE).toMatch(/^[\x00-\x7F]+$/);
    expect(new JsRuleCompiler().compile(NEW_COLOR_RULE_CODE)).toMatchObject({ ok: true });
  });
});

describe('smooth density and dynamic balanced color ramps', () => {
  it('keeps exact counts while storing continuous density and using all eight groups', () => {
    const w = new SimulationWorld({ count: 3 }); w.store.posX.set([0, 5, 8]); w.store.posY.fill(0); w.store.group.set([0, 4, 7]);
    w.grid.build(w.store, 3, 2, 'bounce', bounds);
    const metrics = computeEmergenceMetrics(w.store, w.grid, 10);
    expect(metrics.avgNeighbors).toBe(2); expect(active(w.store.localDensity, 3)).toEqual([Math.fround(0.7), Math.fround(1.2), Math.fround(0.9)]);
  });
  it.each(['speed', 'density'] as const)('maps constant and empty %s fields to finite mid-ramp bounds', mode => {
    const w = new SimulationWorld({ count: 3, initialSpeed: 0 }); w.store.velX.fill(7); w.store.velY.fill(0); w.store.localDensity.fill(7);
    const colors = new Float32Array(9), result = encodeInstanceColors(w.store, mode, colors);
    expect(result).toEqual({ min: 7, max: 7 });
    const stops = mode === 'speed' ? [0x22d3ee, 0xfbbf24] : [0x14b8a6, 0xa3e635];
    for (let c = 0; c < 3; c++) expect(colors[c]).toBeCloseTo((((stops[0] >> (16 - 8 * c)) & 255) + ((stops[1] >> (16 - 8 * c)) & 255)) / 510);
    expect(colors.slice(0, 3)).toEqual(colors.slice(6, 9));
    w.store.count = 0; expect(encodeInstanceColors(w.store, mode, colors)).toEqual({ min: 0, max: 0 });
  });
  it.each(['speed', 'density'] as const)('implements histogram mid-ranks and blended quantiles for a skewed %s field', mode => {
    const w = new SimulationWorld({ count: 100, initialSpeed: 0 }); w.store.velY.fill(0);
    w.store.velX.fill(0); w.store.velX.fill(1, 90, 100); w.store.localDensity.set(w.store.velX);
    const colors = new Float32Array(300); expect(encodeInstanceColors(w.store, mode, colors)).toEqual({ min: 0, max: 1 });
    const ramp = mode === 'speed' ? [0x1e40af, 0x22d3ee, 0xfbbf24, 0xffffff] : [0x4338ca, 0x14b8a6, 0xa3e635, 0xfacc15];
    for (const [id, q, lin] of [[0, 0.45, 0], [99, 0.95, 1]]) {
      const t = (0.65 * q + 0.35 * lin) * 3, stop = Math.min(2, Math.floor(t)), mix = t - stop;
      for (let c = 0; c < 3; c++) expect(colors[id * 3 + c]).toBeCloseTo((((ramp[stop] >> (16 - 8 * c)) & 255) * (1 - mix) + ((ramp[stop + 1] >> (16 - 8 * c)) & 255) * mix) / 255);
    }
    const baseline = colors.slice(); w.store.selected[0] = 1; encodeInstanceColors(w.store, mode, colors);
    expect(colors[1]).toBeGreaterThan(baseline[1]);
    w.store.velX[0] = NaN; w.store.localDensity[0] = Infinity; encodeInstanceColors(w.store, mode, colors);
    expect(colors.every(Number.isFinite)).toBe(true);
  });
  it('uses live group hex colors and custom RGB fallback and returns neutral non-dynamic bounds', () => {
    const w = new SimulationWorld({ count: 2 }); w.store.group.set([7, 0]); w.store.hasCustomColor[0] = 1;
    w.store.customR[0] = 0.3; w.store.customG[0] = 0.4; w.store.customB[0] = 0.5;
    const colors = new Float32Array(6), spec = groups(Array(8).fill(1)); spec[0].color = '#ff0000';
    expect(encodeInstanceColors(w.store, 'rule', colors, spec)).toEqual({ min: 0, max: 1 });
    expect(active(colors, 6)).toEqual([Math.fround(0.3), Math.fround(0.4), 0.5, 1, 0, 0]);
    encodeInstanceColors(w.store, 'group', colors, spec); expect(colors[0]).toBeCloseTo(0xfa / 255);
  });
});
