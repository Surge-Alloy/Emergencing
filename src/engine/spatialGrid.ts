import type { ParticleStore } from './particleStore';
import { MAX_PARTICLES, type BoundaryMode, type Dimension, type WorldBounds } from './types';

export class NeighborBuffer {
  count = 0;
  readonly ids: Int32Array;
  readonly distSq: Float32Array;
  readonly dx: Float32Array;
  readonly dy: Float32Array;
  readonly dz: Float32Array;
  // Float32 output rounding must not change nearest-neighbor order or tie breaks.
  private readonly exactDistSq: Float64Array;

  constructor(readonly capacity = 128) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError('邻居缓冲容量须为正整数');
    }
    this.ids = new Int32Array(capacity);
    this.distSq = new Float32Array(capacity);
    this.dx = new Float32Array(capacity);
    this.dy = new Float32Array(capacity);
    this.dz = new Float32Array(capacity);
    this.exactDistSq = new Float64Array(capacity);
  }

  /** @internal Called only while count is below the query limit. */
  append(id: number, distanceSq: number, dx: number, dy: number, dz: number): void {
    this.write(this.count++, id, distanceSq, dx, dy, dz);
  }

  /** @internal Bounded insertion sort, with particle ID as a deterministic tie break. */
  insertNearest(id: number, distanceSq: number, dx: number, dy: number, dz: number, limit: number): void {
    let at = this.count;
    while (at > 0) {
      const previous = this.exactDistSq[at - 1];
      if (previous < distanceSq || (previous === distanceSq && this.ids[at - 1] < id)) break;
      at--;
    }
    if (at >= limit) return;
    for (let i = Math.min(this.count, limit - 1); i > at; i--) {
      this.ids[i] = this.ids[i - 1];
      this.distSq[i] = this.distSq[i - 1];
      this.exactDistSq[i] = this.exactDistSq[i - 1];
      this.dx[i] = this.dx[i - 1];
      this.dy[i] = this.dy[i - 1];
      this.dz[i] = this.dz[i - 1];
    }
    this.write(at, id, distanceSq, dx, dy, dz);
    this.count = Math.min(this.count + 1, limit);
  }

  private write(at: number, id: number, distanceSq: number, dx: number, dy: number, dz: number): void {
    this.ids[at] = id;
    this.distSq[at] = distanceSq;
    this.exactDistSq[at] = distanceSq;
    this.dx[at] = dx;
    this.dy[at] = dy;
    this.dz[at] = dz;
  }
}

export const MAX_CELLS = 65536;

/** A collision-free bounded uniform grid with reusable linked-list storage. */
export class SpatialHashGrid {
  readonly cellHead = new Int32Array(MAX_CELLS).fill(-1);
  readonly next: Int32Array;
  nx = 1;
  ny = 1;
  nz = 1;
  minCellSize = 0;
  effectiveCellSize = 0;

  private dim: Dimension = 2;
  private boundary: BoundaryMode = 'bounce';
  private halfW = 1;
  private halfH = 1;
  private halfD = 1;
  private cellW = 2;
  private cellH = 2;
  private cellD = 2;
  private built = false;

  constructor(readonly maxParticles = MAX_PARTICLES) {
    if (!Number.isInteger(maxParticles) || maxParticles < 1) {
      throw new RangeError('网格粒子容量须为正整数');
    }
    this.next = new Int32Array(maxParticles).fill(-1);
  }

  build(store: ParticleStore, cellSize: number, dim: Dimension, boundary: BoundaryMode, bounds: WorldBounds): void {
    this.configure(cellSize, dim, boundary, bounds);
    if (!Number.isInteger(store.count) || store.count < 0 || store.count > this.maxParticles || store.count > store.capacity) {
      throw new RangeError('当前粒子数超出网格或存储容量');
    }
    this.link(store, dim);
  }

  configure(cellSize: number, dim: Dimension, boundary: BoundaryMode, bounds: WorldBounds): void {
    this.built = false;
    if (!Number.isFinite(cellSize) || cellSize <= 0) {
      throw new RangeError('网格尺寸须为正有限数');
    }
    if (
      !Number.isFinite(bounds.halfW) || bounds.halfW <= 0 ||
      !Number.isFinite(bounds.halfH) || bounds.halfH <= 0 ||
      !Number.isFinite(bounds.halfD) || bounds.halfD < 0 ||
      (dim === 3 && bounds.halfD === 0)
    ) {
      throw new RangeError('有效世界边界的半尺寸须为正数');
    }
    this.dim = dim;
    this.boundary = boundary;
    // Copy scalar bounds: mutating caller configuration cannot invalidate a built grid.
    this.halfW = bounds.halfW;
    this.halfH = bounds.halfH;
    this.halfD = bounds.halfD;
    const width = 2 * this.halfW;
    const height = 2 * this.halfH;
    const depth = dim === 3 ? 2 * this.halfD : 0;
    this.minCellSize = Math.max(width, height, depth) / MAX_CELLS;
    this.effectiveCellSize = Math.max(cellSize, this.minCellSize);
    for (;;) {
      this.nx = Math.max(1, Math.floor(width / this.effectiveCellSize));
      this.ny = Math.max(1, Math.floor(height / this.effectiveCellSize));
      this.nz = dim === 3 ? Math.max(1, Math.floor(depth / this.effectiveCellSize)) : 1;
      if (this.nx * this.ny * this.nz <= MAX_CELLS) break;
      this.effectiveCellSize *= 2;
    }
    // Equal-width cells tile each periodic axis exactly. A truncated final cell
    // would miss seam neighbors for extents not divisible by requested cell size.
    this.cellW = width / this.nx;
    this.cellH = height / this.ny;
    this.cellD = dim === 3 ? depth / this.nz : 1;
  }

  private link(store: ParticleStore, dim: Dimension): void {
    this.cellHead.fill(-1);
    for (let id = 0; id < store.count; id++) {
      const cx = this.coordinate(store.posX[id], this.halfW, this.nx);
      const cy = this.coordinate(store.posY[id], this.halfH, this.ny);
      const cz = dim === 3 ? this.coordinate(store.posZ[id], this.halfD, this.nz) : 0;
      const cell = cx + this.nx * (cy + this.ny * cz);
      this.next[id] = this.cellHead[cell];
      this.cellHead[cell] = id;
    }
    this.built = true;
  }

  /** Returns the closest min(k, out.capacity) matches, sorted by exact distance. */
  queryNearest(store: ParticleStore, selfId: number, k: number, maxRadius: number, groupMask: number, out: NeighborBuffer): NeighborBuffer {
    return this.query(store, selfId, maxRadius, k, groupMask, out, true);
  }

  /** Returns any min(maxCount, out.capacity) matches, in grid traversal order. */
  queryWithin(store: ParticleStore, selfId: number, radius: number, maxCount: number, groupMask: number, out: NeighborBuffer): NeighborBuffer {
    return this.query(store, selfId, radius, maxCount, groupMask, out, false);
  }

  private coordinate(value: number, half: number, cells: number): number {
    const cell = Math.floor(((value + half) / (2 * half)) * cells);
    return this.boundary === 'wrap'
      ? ((cell % cells) + cells) % cells
      : Math.max(0, Math.min(cells - 1, cell));
  }

  private query(
    store: ParticleStore, selfId: number, radius: number, requested: number,
    groupMask: number, out: NeighborBuffer, nearest: boolean,
  ): NeighborBuffer {
    out.count = 0;
    if (!this.built) throw new Error('请先构建空间网格再查询');
    const limit = Math.min(out.capacity, Math.floor(requested));
    if (
      !(limit > 0) || !(radius >= 0) || (groupMask & 255) === 0 ||
      !Number.isInteger(selfId) || selfId < 0 || selfId >= store.count
    ) return out;

    const x = store.posX[selfId];
    const y = store.posY[selfId];
    const z = this.dim === 3 ? store.posZ[selfId] : 0;
    const cx = this.coordinate(x, this.halfW, this.nx);
    const cy = this.coordinate(y, this.halfH, this.ny);
    const cz = this.dim === 3 ? this.coordinate(z, this.halfD, this.nz) : 0;
    const rx = Math.min(this.nx, Math.ceil(radius / this.cellW));
    const ry = Math.min(this.ny, Math.ceil(radius / this.cellH));
    const rz = this.dim === 3 ? Math.min(this.nz, Math.ceil(radius / this.cellD)) : 0;
    const wrap = this.boundary === 'wrap';
    const startX = wrap ? cx - rx : Math.max(0, cx - rx);
    const startY = wrap ? cy - ry : Math.max(0, cy - ry);
    const startZ = wrap ? cz - rz : Math.max(0, cz - rz);
    // Cap each periodic axis to its cell count so large radii never visit a cell twice.
    const countX = wrap ? Math.min(this.nx, 2 * rx + 1) : Math.min(this.nx - 1, cx + rx) - startX + 1;
    const countY = wrap ? Math.min(this.ny, 2 * ry + 1) : Math.min(this.ny - 1, cy + ry) - startY + 1;
    const countZ = wrap ? Math.min(this.nz, 2 * rz + 1) : Math.min(this.nz - 1, cz + rz) - startZ + 1;
    const radiusSq = radius * radius;
    const width = 2 * this.halfW;
    const height = 2 * this.halfH;
    const depth = 2 * this.halfD;

    // No arrays, closures, iterators, or per-candidate objects on the query path.
    for (let iz = 0; iz < countZ; iz++) {
      const cellZ = wrap ? (startZ + iz + this.nz) % this.nz : startZ + iz;
      for (let iy = 0; iy < countY; iy++) {
        const cellY = wrap ? (startY + iy + this.ny) % this.ny : startY + iy;
        for (let ix = 0; ix < countX; ix++) {
          const cellX = wrap ? (startX + ix + this.nx) % this.nx : startX + ix;
          const cell = cellX + this.nx * (cellY + this.ny * cellZ);
          for (let id = this.cellHead[cell]; id !== -1; id = this.next[id]) {
            if (id === selfId || ((1 << store.group[id]) & groupMask) === 0) continue;
            let dx = store.posX[id] - x;
            let dy = store.posY[id] - y;
            let dz = this.dim === 3 ? store.posZ[id] - z : 0;
            if (wrap) {
              if (dx > this.halfW) dx -= width;
              else if (dx < -this.halfW) dx += width;
              if (dy > this.halfH) dy -= height;
              else if (dy < -this.halfH) dy += height;
              if (this.dim === 3) {
                if (dz > this.halfD) dz -= depth;
                else if (dz < -this.halfD) dz += depth;
              }
            }
            const distanceSq = dx * dx + dy * dy + dz * dz;
            if (distanceSq > radiusSq) continue;
            if (nearest) out.insertNearest(id, distanceSq, dx, dy, dz, limit);
            else {
              out.append(id, distanceSq, dx, dy, dz);
              if (out.count === limit) return out;
            }
          }
        }
      }
    }
    return out;
  }
}
