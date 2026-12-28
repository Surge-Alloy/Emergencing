import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PRESETS } from '../src/presets/presets';
import { parseRuleGroupFile, serializeRuleGroupFile } from '../src/presets/ruleGroupFile';
import { SimulationWorld } from '../src/engine/world';
import { NeighborBuffer } from '../src/engine/spatialGrid';
import { allocateGroupCounts } from '../src/engine/groups';
import { encodeInstanceColors } from '../src/engine/metrics';
import { DEFAULT_GROUPS, GROUP_PALETTE, type GroupSpec, type WorldConfig } from '../src/engine/types';
import { defaultWorkspace } from '../src/workspace';

const preset = (id: string) => PRESETS.find(p => p.id === id)!;
function load(id: string, config: Partial<WorldConfig> = {}) {
  const p = preset(id), w = new SimulationWorld({ ...p.config, ...config });
  w.setRules(p.rules);
  expect(w.getRuleDiagnostics()).toEqual({});
  return w;
}
const positions = (w: SimulationWorld) => [w.store.posX.slice(), w.store.posY.slice(), w.store.posZ.slice()];
const living = (w: SimulationWorld) => Array.from({ length: w.store.count }, (_, i) => i).filter(i => w.store.mem[4 * i] > 0.5);
const groups = (weights: number[]): GroupSpec[] => weights.map((ratio, i) => ({ name: `G${i} 测试组`, color: GROUP_PALETTE[i], ratio }));
const groupCounts = (w: SimulationWorld) => w.getConfig().groups.map((_, g) => Array.from(w.store.group.subarray(0, w.store.count)).filter(v => v === g).length);

// Independent periodic Moore stencil, not the engine's spatial-query implementation
function mooreIds(id: number, side: number, dim: 2 | 3): number[] {
  const x = id % side, y = Math.floor(id / side) % side, z = Math.floor(id / (side * side));
  const wrap = (v: number) => (v + side) % side;
  const ids: number[] = [];
  for (let dz = dim === 3 ? -1 : 0; dz <= (dim === 3 ? 1 : 0); dz++) {
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (dx || dy || dz) ids.push(wrap(x + dx) + side * wrap(y + dy) + side * side * wrap(z + dz));
    }
  }
  return ids;
}

describe('standalone built-in rule group files', () => {
  const directory = resolve(import.meta.dirname, '../src/presets/groups');
  it('ships exactly fourteen schema-v1 files and starts with the four independent Boids rules', () => {
    expect(readdirSync(directory).sort()).toEqual(PRESETS.map(p => `${p.id}.emergencing.json`).sort());
    expect(PRESETS).toHaveLength(14);
    expect(preset('game-of-life').config.renderStyle).toBe('solid');
    expect(defaultWorkspace().presetId).toBe('boids-flocking');
    expect(defaultWorkspace().config).toMatchObject({ count: 1400, seed: 108, colorMode: 'rule', spawnLayout: 'random', ticksPerSecond: 60 });
    expect(PRESETS[0].name).toBe('经典鸟群 Boids 三律');
    expect(PRESETS[0].rules.map(r => [r.id, r.kind, r.enabled])).toEqual([
      ['boids-separation', 'motion', true], ['boids-alignment', 'motion', true],
      ['boids-cohesion', 'motion', true], ['boids-center-color', 'color', true],
    ]);
  });
  it.each(PRESETS)('uses the exact import schema and losslessly exports $id', p => {
    const parsed = parseRuleGroupFile(readFileSync(resolve(directory, `${p.id}.emergencing.json`), 'utf8'))!;
    expect(parsed).not.toBeNull();
    expect(parsed).toEqual({ schemaVersion: 1, ...p });
    const config = new SimulationWorld(parsed.config).getConfig();
    const exported = serializeRuleGroupFile(parsed, config, parsed.rules);
    expect(parseRuleGroupFile(exported)).toEqual({ ...parsed, config });
    const reloaded = parseRuleGroupFile(exported)!;
    expect(serializeRuleGroupFile(reloaded, config, reloaded.rules)).toBe(exported);
    expect(load(p.id).getConfig()).toEqual(config);
  });
  it('declares explicit curated group counts and predator masks', () => {
    for (const id of ['boids-flocking', 'ascii-fluid', 'game-of-life', 'nearest8-cohesion']) {
      expect(preset(id).config.groups).toHaveLength(1);
      expect(preset(id).config.groups![0].ratio).toBe(100);
    }
    expect(preset('particle-life').config.groups!.map(g => g.ratio)).toEqual([25, 25, 25, 25]);
    const p = preset('predator-prey');
    expect(p.config.groups!.map(g => [g.name, g.ratio])).toEqual([['G0 猎物群', 88], ['G1 捕食者', 12]]);
    expect(p.rules.map(r => r.scope.groupsMask)).toEqual([1, 2]);
    expect(p.rules.every(r => r.scope.mode === 'groups')).toBe(true);
    expect(p.rules.every(r => !/ctx\.G[2-7]/.test(r.code))).toBe(true);
    expect(p.rules[0].code).toContain('ctx.G1');
    expect(p.rules[1].code).toContain('ctx.G0');
  });
});

describe('mathematical DSL fields', () => {
  function probe(id: string, dim: 2 | 3, x: number, y: number, z = 0) {
    const w = load(id, { dim, count: 1, initialSpeed: 0 });
    w.store.posX[0] = x;
    w.store.posY[0] = y;
    w.store.posZ[0] = z;
    return w;
  }

  it('heats an infalling core and reverses the radial force at the expanding shock front', () => {
    const w = probe('dsl-supernova-shockwave', 3, 40, 0);
    w.step();
    expect(w.store.accX[0]).toBeCloseTo(-145 * 320 / 68);
    expect(w.store.mem[0]).toBeGreaterThan(0);
    const coreScale = w.buildSnapshot().scales[0];
    w.time = (2.2 + 4.08 * 190 / 380) / 1.15;
    w.store.posX[0] = 190;
    w.store.posY[0] = w.store.posZ[0] = 0;
    w.step();
    expect(w.store.accX[0]).toBeCloseTo(980);
    expect(w.buildSnapshot().scales[0]).toBeGreaterThan(coreScale);
  });

  it('advances the hidden coordinate in 2D without leaking into world Z', () => {
    const lorenz = probe('dsl-lorenz-attractor', 2, 21, -35);
    const thomas = probe('dsl-thomas-labyrinth', 2, 25, 0);
    const hopf = probe('dsl-hopf-fibration', 2, 115, 0);
    for (const w of [lorenz, thomas, hopf]) {
      w.step();
      expect([w.store.posZ[0], w.store.velZ[0], w.store.accZ[0]]).toEqual([0, 0, 0]);
    }
    expect(lorenz.store.mem[0]).toBeCloseTo(2 * (28 - 20) * 3.2 / 60);
    expect(thomas.store.mem[0]).toBeCloseTo(Math.sin(25 * 0.022) * 2.5 / 60);
    expect(hopf.store.mem[0]).toBeCloseTo(145 / 60);
  });

  it.each([2, 3] as const)('follows the negative gradient of the locked %iD standing wave energy', dim => {
    const p = [37, -83, dim === 3 ? 49 : 0];
    const w = probe('dsl-chladni-cymatics', dim, p[0], p[1], p[2]);
    w.updateRuleParams('chladni-standing-wave', { morph_rate: 0, jitter: 0 });
    w.time = 17;
    w.step();
    const amplitude = ([x, y, z]: number[]) => {
      const c = (mode: number, v: number) => Math.cos(mode * Math.PI * v / 280);
      return dim === 2 ? c(5, x) * c(3, y) - c(3, x) * c(5, y)
        : c(5, x) * c(3, y) * c(2, z) - c(3, x) * c(5, z) * c(2, y);
    };
    expect(w.store.mem[0]).toBeCloseTo(Math.abs(amplitude(p)), 5);
    const acc = [w.store.accX[0], w.store.accY[0], w.store.accZ[0]];
    for (let i = 0; i < dim; i++) {
      const energy = (offset: number) => amplitude(p.map((v, axis) => axis === i ? v + offset : v)) ** 2;
      const slope = (energy(0.001) - energy(-0.001)) / 0.002;
      expect(acc[i]).toBeCloseTo(-slope * 320 * 280 / (5 * Math.PI), 3);
    }
  });
});

describe('Conway lattice mathematical exactness', () => {
  it.each([2, 3] as const)('has exactly the periodic Moore neighbor set at every one of 4096 cells in %iD', dim => {
    const w = load('game-of-life', { dim });
    const c = w.getConfig(), side = dim === 2 ? 64 : 16, nb = new NeighborBuffer(32);
    expect(c).toMatchObject({ count: 4096, maxSpeed: 0, initialSpeed: 0, ticksPerSecond: 12, bounds: { halfW: 256, halfH: 256, halfD: 256 } });
    expect(w.store.gridPitch).toBe(512 / side);
    w.grid.build(w.store, c.cellSize, dim, c.boundary, c.bounds);
    for (let id = 0; id < 4096; id++) {
      w.grid.queryWithin(w.store, id, w.store.gridPitch * 1.8, 32, 255, nb);
      expect(nb.count).toBe(dim === 2 ? 8 : 26);
      expect(Array.from(nb.ids.subarray(0, nb.count)).sort((a, b) => a - b))
        .toEqual(mooreIds(id, side, dim).sort((a, b) => a - b));
    }
  });
  it.each([32, 0])('oscillates an exact Blinker at column %i without moving any particle', x => {
    const w = load('game-of-life', { dim: 2 }), before = positions(w), y = 32;
    w.store.mem.fill(0); w.store.nextMem.fill(0);
    const cell = (dx: number, dy: number) => (y + dy) * 64 + (x + dx + 64) % 64;
    const horizontal = [-1, 0, 1].map(dx => cell(dx, 0)).sort((a, b) => a - b);
    const vertical = [-1, 0, 1].map(dy => cell(0, dy)).sort((a, b) => a - b);
    for (const id of horizontal) w.store.mem[4 * id] = 1;
    w.step();
    expect(living(w)).toEqual(vertical);
    expect(positions(w)).toEqual(before);
    w.step();
    expect(living(w)).toEqual(horizontal);
    expect(w.store.mem[cell(0, 0) * 4 + 1]).toBe(2);
    expect(positions(w)).toEqual(before);
    expect(w.getRuleDiagnostics()).toEqual({});
    expect([w.store.velX, w.store.velY, w.store.velZ].every(v => v.every(n => n === 0))).toBe(true);
  });
  it.each([2, 3] as const)('matches an independent full-grid B/S update in %iD', dim => {
    const w = load('game-of-life', { dim }), before = positions(w), side = dim === 2 ? 64 : 16;
    const old = w.store.mem.slice(), expected: number[] = [], counts: number[] = [];
    for (let id = 0; id < 4096; id++) {
      const n = mooreIds(id, side, dim).filter(j => old[j * 4] > 0.5).length;
      counts.push(n);
      const alive = old[id * 4] > 0.5;
      if (dim === 2 ? (alive ? n === 2 || n === 3 : n === 3) : (alive ? n === 4 || n === 5 : n === 5)) expected.push(id);
    }
    w.step();
    expect(living(w)).toEqual(expected);
    expect(Array.from({ length: 4096 }, (_, i) => w.store.mem[i * 4 + 2])).toEqual(counts);
    expect(positions(w)).toEqual(before);
    const snapshot = w.buildSnapshot();
    expect(snapshot.diagnostics).toEqual({});
    expect(new Set(snapshot.scales).size).toBe(2);
  });
});

describe('IOCCC SPH same-tick two-pass memory', () => {
  const fluid = (xs: number[], dim: 2 | 3 = 2) => {
    const w = load('ascii-fluid', { count: xs.length, dim, damping: 0, spawnLayout: 'random', initialSpeed: 0 });
    w.store.posX.set(xs); w.store.posY.fill(0); w.store.posZ.fill(0);
    w.updateRuleParams('sph-forces', { gravity: 0, viscosity: 0 });
    return w;
  };
  it.each([2, 3] as const)('commits both density slots before neighbor pressure reads and attracts a sparse pair in %iD', dim => {
    const w = fluid([-7, 7], dim);
    expect(w.store.mem.every(v => v === 0)).toBe(true);
    w.step();
    const q = 0.5, rho = 1 + q * q, near = q * q * q;
    const force = 135 * (rho - 4.2) * q + 215 * (near + near) * q * q;
    expect(force).toBeLessThan(0);
    for (const id of [0, 1]) {
      expect(w.store.mem[id * 4]).toBeCloseTo(rho, 6);
      expect(w.store.mem[id * 4]).toBeGreaterThan(1);
      expect(w.store.mem[id * 4 + 1]).toBeCloseTo(near, 6);
    }
    // This exact value fails if nb.mem reads zeros or previous-tick density
    expect(w.store.velX[0]).toBeCloseTo(-force / 60, 5);
    expect(w.store.velX[1]).toBeCloseTo(force / 60, 5);
    expect(w.store.posX[0]).toBeGreaterThan(-7);
    expect(w.store.posX[1]).toBeLessThan(7);
    expect(w.getRuleDiagnostics()).toEqual({});
  });
  it('uses every neighbors newly committed density and remains symmetric under particle reversal', () => {
    const xs = [-14, 0, 8];
    const rho = xs.map(x => 1 + xs.reduce((sum, other) => sum + (other !== x ? Math.max(0, 1 - Math.abs(other - x) / 28) ** 2 : 0), 0));
    const near = xs.map(x => xs.reduce((sum, other) => sum + (other !== x ? Math.max(0, 1 - Math.abs(other - x) / 28) ** 3 : 0), 0));
    const expected = xs.map((x, i) => xs.reduce((sum, other, j) => {
      if (i === j) return sum;
      const q = Math.max(0, 1 - Math.abs(other - x) / 28);
      const force = 0.5 * 135 * (rho[i] + rho[j] - 8.4) * q + 215 * (near[i] + near[j]) * q * q;
      return sum - Math.sign(other - x) * force / 60;
    }, 0));
    const a = fluid(xs), b = fluid([...xs].reverse());
    a.step(); b.step();
    for (let i = 0; i < xs.length; i++) {
      expect(a.store.mem[i * 4]).toBeCloseTo(rho[i], 6);
      expect(a.store.velX[i]).toBeCloseTo(expected[i], 5);
      expect(a.store.velX[i]).toBeCloseTo(b.store.velX[2 - i], 6);
      expect(a.store.posX[i]).toBeCloseTo(b.store.posX[2 - i], 6);
    }
  });
  it('repels tightly packed particles above rest density on the first tick', () => {
    const w = fluid(Array.from({ length: 25 }, (_, i) => (i % 5 - 2) * 2));
    for (let i = 0; i < 25; i++) w.store.posY[i] = (Math.floor(i / 5) - 2) * 2;
    w.step();
    for (let i = 0; i < 25; i++) expect(w.store.mem[i * 4]).toBeGreaterThan(4.2);
    expect(w.store.velX[10]).toBeLessThan(0);
    expect(w.store.velX[14]).toBeGreaterThan(0);
    expect(w.store.posX[10]).toBeLessThan(-4);
    expect(w.store.posX[14]).toBeGreaterThan(4);
    expect(w.getRuleDiagnostics()).toEqual({});
  });
});

describe('Boids flocking and RGB display', () => {
  it('increases polarization under the real three-law preset', () => {
    const w = load('boids-flocking', { count: 240, bounds: { halfW: 120, halfH: 90, halfD: 90 } });
    const before = w.buildSnapshot().metrics.polarization;
    w.step(240);
    const frame = w.buildSnapshot();
    expect(before).toBeLessThan(0.15);
    expect(frame.metrics.polarization).toBeGreaterThan(before + 0.15);
    expect(frame.diagnostics).toEqual({});
    expect(frame.positions.every(Number.isFinite)).toBe(true);
  });
  it('colors the core and edge with exact distinct RGB and follows the current global center', () => {
    const w = load('boids-flocking', { count: 3, initialSpeed: 0 });
    w.store.posX.set([-260, 0, 260]); w.store.posY.fill(0);
    const before = positions(w), frame = w.buildSnapshot();
    const core = Array.from(frame.colors.slice(3, 6)), edge = Array.from(frame.colors.slice(0, 3));
    [1, 215 / 255, 85 / 255].forEach((value, i) => expect(core[i]).toBeCloseTo(value, 6));
    [0.28, 215 * 0.45 / 255, 1].forEach((value, i) => expect(edge[i]).toBeCloseTo(value, 6));
    expect(edge).not.toEqual(core);
    expect(frame.colors.slice(0, 3)).toEqual(frame.colors.slice(6, 9));
    expect(positions(w)).toEqual(before); expect(w.tick).toBe(0);
    for (let i = 0; i < 3; i++) w.store.posX[i] += 30;
    expect(w.buildSnapshot().colors).toEqual(frame.colors);
    w.setRules(preset('boids-flocking').rules.map(r => ({ ...r, enabled: r.kind !== 'color' })));
    expect(w.buildSnapshot().colors).not.toEqual(frame.colors);
  });
});

describe('group ratio allocation and live reassignment', () => {
  it.each([
    { weights: [100], count: 101, expected: [101] },
    { weights: [88, 12], count: 1800, expected: [1584, 216] },
    { weights: [2, 3, 5, 7, 11], count: 103, expected: [7, 11, 18, 26, 41] },
  ])('allocates exact counts for $weights', ({ weights, count, expected }) => {
    const spec = groups(weights), w = new SimulationWorld({ count, groups: spec });
    expect(allocateGroupCounts(count, spec)).toEqual(expected);
    expect(groupCounts(w)).toEqual(expected);
    const before = positions(w);
    w.store.assignGroups(spec, 123);
    expect(groupCounts(w)).toEqual(expected);
    expect(positions(w)).toEqual(before);
  });
  it('defaults to one group and live changes to five groups preserve all physical state', () => {
    const w = new SimulationWorld({ count: 103 });
    expect(w.getConfig().groups).toEqual(DEFAULT_GROUPS); expect(groupCounts(w)).toEqual([103]);
    w.step(2); w.store.mem[0] = 17; w.setSelection([2, 7]);
    const before = positions(w), velocity = [w.store.velX.slice(), w.store.velY.slice(), w.store.velZ.slice()], memory = w.store.mem.slice();
    w.setConfig({ groups: groups([2, 3, 5, 7, 11]) });
    expect(groupCounts(w)).toEqual([7, 11, 18, 26, 41]);
    expect(positions(w)).toEqual(before);
    expect([w.store.velX, w.store.velY, w.store.velZ]).toEqual(velocity);
    expect(w.store.mem).toEqual(memory); expect(w.tick).toBe(2);
    expect(w.buildSnapshot().selectedCount).toBe(2);
  });
});

const ramps = {
  speed: [0x1e40af, 0x22d3ee, 0xfbbf24, 0xffffff],
  density: [0x4338ca, 0x14b8a6, 0xa3e635, 0xfacc15],
};
// Recover color-ramp position by projecting onto each of the three RGB segments
function rampPosition(rgb: Float32Array, ramp: number[]): number {
  const stops = ramp.map(color => [16, 8, 0].map(shift => ((color >>> shift) & 255) / 255));
  let bestError = Infinity, best = 0;
  for (let segment = 0; segment < 3; segment++) {
    const a = stops[segment], delta = a.map((v, c) => stops[segment + 1][c] - v);
    const t = Math.max(0, Math.min(1, delta.reduce((sum, v, c) => sum + v * (rgb[c] - a[c]), 0) / delta.reduce((sum, v) => sum + v * v, 0)));
    const error = a.reduce((sum, v, c) => sum + (v + delta[c] * t - rgb[c]) ** 2, 0);
    if (error < bestError) { bestError = error; best = (segment + t) / 3; }
  }
  expect(bestError).toBeLessThan(1e-10);
  return best;
}

describe.each(['speed', 'density'] as const)('dynamic quantile %s color scaling', mode => {
  it.each([
    { name: 'skewed', value: (t: number) => t ** 5 },
    { name: 'small', value: (t: number) => 1e-9 + t * 2e-9 },
    { name: 'large', value: (t: number) => 1e12 + t * 2e12 },
  ])('balances nonconstant $name values near mid-ramp and reports colorBounds', ({ value }) => {
    const w = new SimulationWorld({ count: 257, initialSpeed: 0 }), colors = new Float32Array(257 * 3);
    for (let id = 0; id < 257; id++) {
      w.store.velX[id] = value(id / 256); w.store.localDensity[id] = value(id / 256);
    }
    const bounds = encodeInstanceColors(w.store, mode, colors);
    expect(Number.isFinite(bounds.min) && Number.isFinite(bounds.max)).toBe(true);
    expect(bounds.max).toBeGreaterThan(bounds.min);
    const t = Array.from({ length: 257 }, (_, id) => rampPosition(colors.subarray(id * 3, id * 3 + 3), ramps[mode]));
    expect(t.every((v, i) => i === 0 || v >= t[i - 1] - 1e-6)).toBe(true);
    expect(t.at(-1)! - t[0]).toBeGreaterThan(0.7);
    expect(Math.abs(t.reduce((sum, v) => sum + v, 0) / t.length - 0.5)).toBeLessThan(0.12);
    expect(new Set(t.map(v => v.toFixed(5))).size).toBeGreaterThan(32);
  });
  it('populates snapshot colorBounds from the encoder', () => {
    const w = load('boids-flocking', { count: 12, colorMode: mode, initialSpeed: 0 });
    w.store.posY.fill(0); for (let i = 0; i < 12; i++) { w.store.posX[i] = i * i; w.store.velX[i] = i * 7; }
    const frame = w.buildSnapshot(), colors = new Float32Array(36);
    expect(frame.colorBounds).toEqual(encodeInstanceColors(w.store, mode, colors));
    expect(frame.colorBounds.max).toBeGreaterThan(frame.colorBounds.min);
    expect(frame.colors).toEqual(colors);
  });
});
