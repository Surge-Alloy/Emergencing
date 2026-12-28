import { describe, expect, it } from 'vitest';
import { mulberry32, ParticleStore } from '../src/engine/particleStore';
import { NeighborBuffer, SpatialHashGrid } from '../src/engine/spatialGrid';
import { GROUP_PALETTE, type BoundaryMode, type Dimension, type WorldBounds } from '../src/engine/types';
import { VecPool } from '../src/engine/vecPool';

const bounds: WorldBounds = { halfW: 300, halfH: 240, halfD: 200 };
const groups = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `G${i} 测试组`, color: GROUP_PALETTE[i % 8], ratio: 1 }));
const dimensions: Dimension[] = [2, 3];
const boundaries: BoundaryMode[] = ['bounce', 'wrap'];

function delta(raw: number, half: number, boundary: BoundaryMode): number {
  if (boundary !== 'wrap') return raw;
  if (raw > half) return raw - 2 * half;
  if (raw < -half) return raw + 2 * half;
  return raw;
}

function bruteForce(
  store: ParticleStore, self: number, dim: Dimension, boundary: BoundaryMode,
  radius: number, groupMask = 15, world = bounds,
) {
  const result: { id: number; distSq: number; dx: number; dy: number; dz: number }[] = [];
  for (let id = 0; id < store.count; id++) {
    if (id === self || ((1 << store.group[id]) & groupMask) === 0) continue;
    const dx = delta(store.posX[id] - store.posX[self], world.halfW, boundary);
    const dy = delta(store.posY[id] - store.posY[self], world.halfH, boundary);
    const dz = dim === 2 ? 0 : delta(store.posZ[id] - store.posZ[self], world.halfD, boundary);
    const distSq = dx * dx + dy * dy + dz * dz;
    if (distSq <= radius * radius) result.push({ id, distSq, dx, dy, dz });
  }
  return result.sort((a, b) => a.distSq - b.distSq || a.id - b.id);
}

for (const dim of dimensions) {
  for (const boundary of boundaries) {
    describe(`${dim}D / ${boundary}`, () => {
      it('matches all 400 brute-force nearest-8 queries within radius 180', () => {
        const store = new ParticleStore();
        store.resetSeeded(400, 0x12345678, dim, bounds);
        const grid = new SpatialHashGrid();
        grid.build(store, 47, dim, boundary, bounds);
        const out = new NeighborBuffer();
        for (let self = 0; self < store.count; self++) {
          grid.queryNearest(store, self, 8, 180, 15, out);
          const expected = bruteForce(store, self, dim, boundary, 180).slice(0, 8);
          expect(Array.from(out.ids.subarray(0, out.count))).toEqual(expected.map(n => n.id));
          for (let n = 0; n < out.count; n++) {
            expect(out.distSq[n]).toBe(Math.fround(expected[n].distSq));
            expect(out.dx[n]).toBe(Math.fround(expected[n].dx));
            expect(out.dy[n]).toBe(Math.fround(expected[n].dy));
            expect(out.dz[n]).toBe(Math.fround(expected[n].dz));
          }
        }
      });

      it('filters both query methods by group mask and returns exact within sets', () => {
        const store = new ParticleStore(400);
        store.resetSeeded(400, 42, dim, bounds, 20, groups(4));
        const grid = new SpatialHashGrid(400);
        grid.build(store, 53, dim, boundary, bounds);
        const out = new NeighborBuffer(400);
        for (let self = 0; self < store.count; self++) {
          const expected = bruteForce(store, self, dim, boundary, 180, 1 << 2);
          grid.queryNearest(store, self, 8, 180, 1 << 2, out);
          expect(Array.from(out.ids.subarray(0, out.count))).toEqual(expected.slice(0, 8).map(n => n.id));
          grid.queryWithin(store, self, 180, 400, 1 << 2, out);
          const ids = Array.from(out.ids.subarray(0, out.count));
          expect(ids.sort((a, b) => a - b)).toEqual(expected.map(n => n.id).sort((a, b) => a - b));
          for (let n = 0; n < out.count; n++) expect(store.group[out.ids[n]]).toBe(2);
        }
      });

      it('visits each cell once even when the radius covers the entire world', () => {
        const store = new ParticleStore(40);
        store.resetSeeded(40, 7, dim, bounds);
        const grid = new SpatialHashGrid(40);
        grid.build(store, 90, dim, boundary, bounds);
        const out = new NeighborBuffer(40);
        grid.queryWithin(store, 0, 5000, 40, 15, out);
        expect(out.count).toBe(39);
        expect(new Set(out.ids.subarray(0, out.count)).size).toBe(39);
        grid.queryNearest(store, 0, 40, Infinity, 15, out);
        expect(Array.from(out.ids.subarray(0, out.count))).toEqual(
          bruteForce(store, 0, dim, boundary, Infinity).map(n => n.id),
        );
      });
    });
  }
}

function placedStore(points: number[][]): ParticleStore {
  const store = new ParticleStore(points.length);
  store.count = points.length;
  points.forEach(([x, y = 0, z = 0], id) => {
    store.posX[id] = x;
    store.posY[id] = y;
    store.posZ[id] = z;
  });
  return store;
}

describe('spatial grid edge cases', () => {
  it('reports self-to-neighbor toroidal seam deltas in both directions', () => {
    const store = placedStore([[295], [-295]]);
    const grid = new SpatialHashGrid(2);
    const out = new NeighborBuffer();
    grid.build(store, 47, 2, 'wrap', bounds);
    grid.queryNearest(store, 0, 8, 20, 15, out);
    expect(out.count).toBe(1);
    expect(out.ids[0]).toBe(1);
    expect(out.dx[0]).toBe(10);
    expect(out.distSq[0]).toBe(100);
    grid.queryWithin(store, 1, 20, 8, 15, out);
    expect(out.count).toBe(1);
    expect(out.dx[0]).toBe(-10);
    grid.build(store, 47, 2, 'bounce', bounds);
    grid.queryNearest(store, 0, 8, 20, 15, out);
    expect(out.count).toBe(0);
  });

  it('handles Y/Z seams and ignores stored Z in 2D', () => {
    const store = placedStore([[0, 235, 195], [0, -235, -195]]);
    const grid = new SpatialHashGrid(2);
    const out = new NeighborBuffer();
    grid.build(store, 47, 3, 'wrap', bounds);
    grid.queryWithin(store, 0, 15, 8, 15, out);
    expect(out.count).toBe(1);
    expect([out.dx[0], out.dy[0], out.dz[0], out.distSq[0]]).toEqual([0, 10, 10, 200]);
    grid.build(store, 47, 2, 'wrap', bounds);
    grid.queryNearest(store, 0, 8, 10, 15, out);
    expect(out.count).toBe(1);
    expect(out.dz[0]).toBe(0);
    expect(out.distSq[0]).toBe(100);
  });

  it('includes radius endpoints, excludes self, and uses ID to break ties', () => {
    const store = placedStore([[0], [3, 4], [-3, -4], [0]]);
    const grid = new SpatialHashGrid(4);
    const out = new NeighborBuffer();
    grid.build(store, 5, 2, 'bounce', bounds);
    grid.queryNearest(store, 0, 8, 5, 15, out);
    expect(Array.from(out.ids.subarray(0, out.count))).toEqual([3, 1, 2]);
    grid.queryWithin(store, 0, 0, 8, 15, out);
    expect(out.count).toBe(1);
    expect(out.ids[0]).toBe(3);
  });

  it('sorts using full precision rather than rounded Float32 distances', () => {
    const store = placedStore([[0], [10, 0.0002], [10, 0.0001]]);
    const grid = new SpatialHashGrid(3);
    const out = new NeighborBuffer();
    grid.build(store, 50, 2, 'bounce', bounds);
    grid.queryNearest(store, 0, 1, 20, 15, out);
    expect(out.ids[0]).toBe(2);
    grid.queryNearest(store, 0, 2, 20, 15, out);
    expect(Array.from(out.ids.subarray(0, out.count))).toEqual([2, 1]);
  });

  it('clamps requests to output capacity and resets counts on empty queries', () => {
    const store = placedStore([[0], [1], [2], [3]]);
    const grid = new SpatialHashGrid(4);
    const out = new NeighborBuffer(2);
    grid.build(store, 2, 2, 'wrap', bounds);
    grid.queryNearest(store, 0, 100, 20, 15, out);
    expect(Array.from(out.ids)).toEqual([1, 2]);
    expect(out.count).toBe(2);
    grid.queryWithin(store, 0, 20, 100, 15, out);
    expect(out.count).toBe(2);
    grid.queryNearest(store, 0, 8, 20, 0, out);
    expect(out.count).toBe(0);
    grid.queryWithin(store, 0, 20, 0, 15, out);
    expect(out.count).toBe(0);
    grid.queryNearest(store, 0, 8, -1, 15, out);
    expect(out.count).toBe(0);
  });

  it('bounds cell storage and handles tiny requested cells and anisotropic worlds', () => {
    const world = { halfW: 300, halfH: 1, halfD: 0.1 };
    const store = new ParticleStore(40);
    store.resetSeeded(40, 56, 3, world);
    const grid = new SpatialHashGrid(40);
    const out = new NeighborBuffer();
    grid.build(store, 0.00001, 3, 'wrap', world);
    expect(grid.nx * grid.ny * grid.nz).toBeLessThanOrEqual(65536);
    expect(grid.cellHead.length).toBe(65536);
    expect(grid.effectiveCellSize).toBeGreaterThanOrEqual(grid.minCellSize);
    for (let id = 0; id < store.count; id++) {
      grid.queryNearest(store, id, 8, 180, 15, out);
      expect(Array.from(out.ids.subarray(0, out.count))).toEqual(
        bruteForce(store, id, 3, 'wrap', 180, 15, world).slice(0, 8).map(n => n.id),
      );
    }
  });

  it('clamps bounce cells, wraps edge cells, and clears old lists on rebuild', () => {
    const store = placedStore([[300, 240], [-300, -240], [0, 0]]);
    const grid = new SpatialHashGrid(3);
    const head = grid.cellHead;
    const next = grid.next;
    const out = new NeighborBuffer();
    for (const boundary of boundaries) {
      grid.build(store, 47, 2, boundary, bounds);
      grid.queryNearest(store, 0, 8, 1000, 15, out);
      expect(Array.from(out.ids.subarray(0, out.count))).toEqual(
        bruteForce(store, 0, 2, boundary, 1000).map(n => n.id),
      );
    }
    store.count = 1;
    grid.build(store, 47, 3, 'wrap', bounds);
    grid.queryWithin(store, 0, 1000, 128, 15, out);
    expect(out.count).toBe(0);
    expect(grid.cellHead).toBe(head);
    expect(grid.next).toBe(next);
    store.count = 0;
    grid.build(store, 100, 2, 'wrap', bounds);
    grid.queryNearest(store, 0, 8, 1000, 15, out);
    expect(out.count).toBe(0);
  });
});

describe('ParticleStore', () => {
  it('allocates the canonical SoA buffers and defaults to capacity 16384', () => {
    const store = new ParticleStore();
    expect(store.capacity).toBe(16384);
    expect(store.maxCount).toBe(16384);
    expect(store.count).toBe(0);
    for (const key of [
      'posX', 'posY', 'posZ', 'velX', 'velY', 'velZ', 'accX', 'accY', 'accZ',
      'dvX', 'dvY', 'dvZ', 'mass', 'localDensity',
    ] as const) {
      expect(store[key]).toBeInstanceOf(Float32Array);
      expect(store[key].length).toBe(16384);
    }
    expect(store.mem.length).toBe(4 * 16384);
    expect(store.nextMem.length).toBe(4 * 16384);
    expect(store.group).toBeInstanceOf(Uint8Array);
    expect(store.selected).toBeInstanceOf(Uint8Array);
  });

  it('uses reproducible seeded positions, fixed speed, valid groups, and clean state', () => {
    for (const dim of dimensions) {
      const a = new ParticleStore(80);
      const b = new ParticleStore(80);
      a.resetSeeded(80, 123, dim, bounds, 12, groups(3));
      b.resetSeeded(80, 123, dim, bounds, 12, groups(3));
      expect(a.posX).toEqual(b.posX);
      expect(a.posY).toEqual(b.posY);
      expect(a.posZ).toEqual(b.posZ);
      expect(a.velX).toEqual(b.velX);
      expect(a.velY).toEqual(b.velY);
      expect(a.velZ).toEqual(b.velZ);
      for (let id = 0; id < a.count; id++) {
        expect(Math.abs(a.posX[id])).toBeLessThanOrEqual(bounds.halfW);
        expect(Math.abs(a.posY[id])).toBeLessThanOrEqual(bounds.halfH);
        expect(Math.abs(a.posZ[id])).toBeLessThanOrEqual(dim === 2 ? 0 : bounds.halfD);
        expect(Math.hypot(a.velX[id], a.velY[id], a.velZ[id])).toBeCloseTo(12, 5);
        expect(a.group[id]).toBeLessThan(3);
        expect(a.mass[id]).toBe(1);
      }
      a.mem.fill(9); a.nextMem.fill(9); a.selected.fill(1);
      a.accX.fill(5); a.localDensity.fill(8);
      a.resetSeeded(40, 123, dim, bounds, 0, groups(1));
      expect(a.count).toBe(40);
      expect(a.mem.every(v => v === 0)).toBe(true);
      expect(a.nextMem.every(v => v === 0)).toBe(true);
      expect(a.selected.every(v => v === 0)).toBe(true);
      expect(a.accX.every(v => v === 0)).toBe(true);
      expect(a.localDensity.every(v => v === 0)).toBe(true);
      expect(a.group.every(v => v === 0)).toBe(true);
      expect(a.velX.every(v => v === 0)).toBe(true);
      b.resetSeeded(80, 124, dim, bounds);
      expect(a.posX).not.toEqual(b.posX);
    }
  });

  it('clears all six active accumulators without changing snapshot or memory', () => {
    const store = new ParticleStore(8);
    store.resetSeeded(8, 1, 3, bounds);
    const positions = store.posX.slice();
    for (const key of ['accX', 'accY', 'accZ', 'dvX', 'dvY', 'dvZ'] as const) store[key].fill(5);
    store.mem.fill(3); store.nextMem.fill(4);
    store.clearAccumulators();
    for (const key of ['accX', 'accY', 'accZ', 'dvX', 'dvY', 'dvZ'] as const) {
      expect(store[key].every(v => v === 0)).toBe(true);
    }
    expect(store.posX).toEqual(positions);
    expect(store.mem.every(v => v === 3)).toBe(true);
    expect(store.nextMem.every(v => v === 4)).toBe(true);
  });

  it('enforces 2D across position, velocity, acceleration, and delta velocity', () => {
    const store = new ParticleStore(20);
    store.resetSeeded(20, 2, 3, bounds);
    store.accZ.fill(3); store.dvZ.fill(4);
    const x = store.posX.slice();
    const y = store.posY.slice();
    store.enforce2D();
    for (const key of ['posZ', 'velZ', 'accZ', 'dvZ'] as const) expect(store[key].every(v => v === 0)).toBe(true);
    expect(store.posX).toEqual(x);
    expect(store.posY).toEqual(y);
  });

  it('unflattens deterministically using the specified seed mix without disturbing 3D state', () => {
    const store = new ParticleStore(100);
    store.resetSeeded(100, 123, 2, bounds);
    const x = store.posX.slice();
    store.unflattenZIfFlat(bounds.halfD, 42);
    const random = mulberry32(42 ^ 0x9e3779b9);
    for (let id = 0; id < store.count; id++) {
      expect(store.posZ[id]).toBe(Math.fround((random() * 2 - 1) * bounds.halfD * 0.35));
      expect(Math.abs(store.posZ[id])).toBeLessThanOrEqual(bounds.halfD * 0.35);
    }
    expect(store.posZ.some(z => z < 0)).toBe(true);
    expect(store.posZ.some(z => z > 0)).toBe(true);
    expect(store.posX).toEqual(x);
    const before = store.posZ.slice();
    store.unflattenZIfFlat(bounds.halfD, 99);
    expect(store.posZ).toEqual(before);
    store.enforce2D();
    store.posZ[0] = 0.00001;
    store.unflattenZIfFlat(bounds.halfD, 42);
    expect(store.posZ).toEqual(before);
  });

  it('rejects invalid reset counts, group counts, speed, and capacity', () => {
    expect(() => new ParticleStore(0)).toThrow(RangeError);
    const store = new ParticleStore(10);
    expect(() => store.resetSeeded(11, 1, 2, bounds)).toThrow(RangeError);
    expect(() => store.resetSeeded(-1, 1, 2, bounds)).toThrow(RangeError);
    expect(() => store.resetSeeded(1.5, 1, 2, bounds)).toThrow(RangeError);
    expect(() => store.resetSeeded(10, 1, 2, bounds, 20, groups(9))).toThrow(RangeError);
    expect(() => store.resetSeeded(10, 1, 2, bounds, -1)).toThrow(RangeError);
  });
});

describe('VecPool', () => {
  it('guards zero-length normalization and limits without producing NaN', () => {
    const pool = new VecPool();
    expect(pool.capacity).toBe(512);
    for (const v of [pool.alloc().norm(), pool.alloc().limit(5), pool.alloc(1, 2, 3).limit(0)]) {
      expect([v.x, v.y, v.z]).toEqual([0, 0, 0]);
      expect(Number.isNaN(v.len())).toBe(false);
    }
  });

  it('performs non-mutating chained math and reuses the same pooled slots after reset', () => {
    const pool = new VecPool();
    const a = pool.alloc(4, 6, 0);
    const b = pool.alloc(1, 2, 0);
    const v = a.sub(b).norm().scale(2.5);
    expect(v.x).toBeCloseTo(1.5, 12);
    expect(v.y).toBeCloseTo(2, 12);
    expect(v.z).toBe(0);
    expect([a.x, a.y, a.z]).toEqual([4, 6, 0]);
    expect(a.lenSq()).toBe(52);
    expect(a.clone()).not.toBe(a);
    expect(a.add(b).x).toBe(5);
    expect(a.limit(2).len()).toBeCloseTo(2);
    expect(a.limit(20).len()).toBeCloseTo(a.len());
    pool.reset();
    expect(pool.alloc(9, 8, 7)).toBe(a);
    expect([a.x, a.y, a.z]).toEqual([9, 8, 7]);
  });

  it('expands without overwriting live scratch vectors and reuses expanded capacity', () => {
    const pool = new VecPool(2);
    const held = pool.alloc(1, 2, 3);
    const refs = [held];
    for (let i = 1; i < 700; i++) refs.push(pool.alloc(i, 0, 0));
    expect(new Set(refs).size).toBe(700);
    expect([held.x, held.y, held.z]).toEqual([1, 2, 3]);
    const capacity = pool.capacity;
    pool.reset();
    for (const ref of refs) expect(pool.alloc()).toBe(ref);
    expect(pool.capacity).toBe(capacity);
  });
});


describe('grid storage and input validation', () => {
  it('caps balanced 3D grids and reuses output buffers between queries', () => {
    const store = new ParticleStore(40);
    store.resetSeeded(40, 91, 3, bounds);
    const grid = new SpatialHashGrid(40);
    const out = new NeighborBuffer();
    const ids = out.ids;
    const distances = out.distSq;
    const dx = out.dx;
    const dy = out.dy;
    const dz = out.dz;
    grid.build(store, 0.00001, 3, 'wrap', bounds);
    expect(grid.nx * grid.ny * grid.nz).toBeLessThanOrEqual(65536);
    for (let self = 0; self < store.count; self++) {
      grid.queryNearest(store, self, 8, 180, 15, out);
      expect(Array.from(out.ids.subarray(0, out.count))).toEqual(
        bruteForce(store, self, 3, 'wrap', 180).slice(0, 8).map(n => n.id),
      );
    }
    expect(out.ids).toBe(ids);
    expect(out.distSq).toBe(distances);
    expect(out.dx).toBe(dx);
    expect(out.dy).toBe(dy);
    expect(out.dz).toBe(dz);
  });

  it('rejects invalid construction and build inputs without hanging', () => {
    const store = placedStore([[0], [1]]);
    const grid = new SpatialHashGrid(2);
    const out = new NeighborBuffer();
    expect(() => new NeighborBuffer(0)).toThrow(RangeError);
    expect(() => new SpatialHashGrid(0)).toThrow(RangeError);
    expect(() => new VecPool(0)).toThrow(RangeError);
    expect(() => grid.queryWithin(store, 0, 10, 8, 15, out)).toThrow();
    expect(() => grid.build(store, 0, 2, 'bounce', bounds)).toThrow(RangeError);
    expect(() => grid.build(store, NaN, 2, 'bounce', bounds)).toThrow(RangeError);
    expect(() => grid.build(store, 10, 3, 'bounce', { ...bounds, halfD: 0 })).toThrow(RangeError);
    expect(() => new SpatialHashGrid(1).build(store, 10, 2, 'bounce', bounds)).toThrow(RangeError);
  });

  it('allows a zero-depth world in 2D and a single cell on every axis', () => {
    const world = { ...bounds, halfD: 0 };
    const store = new ParticleStore(40);
    store.resetSeeded(40, 123, 2, world);
    const grid = new SpatialHashGrid(40);
    const out = new NeighborBuffer(40);
    grid.build(store, 5000, 2, 'wrap', world);
    expect([grid.nx, grid.ny, grid.nz]).toEqual([1, 1, 1]);
    grid.queryNearest(store, 0, 40, Infinity, 15, out);
    expect(Array.from(out.ids.subarray(0, out.count))).toEqual(
      bruteForce(store, 0, 2, 'wrap', Infinity, 15, world).map(n => n.id),
    );
  });
});
