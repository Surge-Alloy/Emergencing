import { MAX_PARTICLES, DEFAULT_GROUPS, type Dimension, type WorldBounds, type GroupSpec, type SpawnLayout } from './types';
import { allocateGroupCounts } from './groups';

/** Reproducible 32-bit PRNG returning values in [0, 1). */
export function mulberry32(seed: number): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export class ParticleStore {
  readonly capacity: number;
  readonly maxCount: number;
  count = 0;

  readonly posX: Float32Array;
  readonly posY: Float32Array;
  readonly posZ: Float32Array;
  readonly velX: Float32Array;
  readonly velY: Float32Array;
  readonly velZ: Float32Array;
  readonly accX: Float32Array;
  readonly accY: Float32Array;
  readonly accZ: Float32Array;
  readonly dvX: Float32Array;
  readonly dvY: Float32Array;
  readonly dvZ: Float32Array;
  readonly mass: Float32Array;
  readonly localDensity: Float32Array;
  // Memory layout: particle ID * 4 + slot, where slot is 0..3.
  mem: Float32Array<ArrayBuffer>;
  nextMem: Float32Array<ArrayBuffer>;
  readonly group: Uint8Array;
  readonly selected: Uint8Array;
  readonly customR: Float32Array;
  readonly customG: Float32Array;
  readonly customB: Float32Array;
  readonly hasCustomColor: Uint8Array;
  readonly scale: Float32Array;
  gridPitch = 16;

  constructor(capacity = MAX_PARTICLES) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError('粒子存储容量须为正整数');
    }
    this.capacity = capacity;
    this.maxCount = capacity;
    this.posX = new Float32Array(capacity);
    this.posY = new Float32Array(capacity);
    this.posZ = new Float32Array(capacity);
    this.velX = new Float32Array(capacity);
    this.velY = new Float32Array(capacity);
    this.velZ = new Float32Array(capacity);
    this.accX = new Float32Array(capacity);
    this.accY = new Float32Array(capacity);
    this.accZ = new Float32Array(capacity);
    this.dvX = new Float32Array(capacity);
    this.dvY = new Float32Array(capacity);
    this.dvZ = new Float32Array(capacity);
    this.mass = new Float32Array(capacity).fill(1);
    this.localDensity = new Float32Array(capacity);
    this.mem = new Float32Array(4 * capacity);
    this.nextMem = new Float32Array(4 * capacity);
    this.group = new Uint8Array(capacity);
    this.selected = new Uint8Array(capacity);
    this.customR = new Float32Array(capacity);
    this.customG = new Float32Array(capacity);
    this.customB = new Float32Array(capacity);
    this.hasCustomColor = new Uint8Array(capacity);
    this.scale = new Float32Array(capacity).fill(1);
  }

  resetSeeded(
    count: number, seed: number, dim: Dimension, bounds: WorldBounds,
    initialSpeed = 20, groups: readonly GroupSpec[] = DEFAULT_GROUPS, spawnLayout: SpawnLayout = 'random',
  ): void {
    if (!Number.isInteger(count) || count < 0 || count > this.capacity) {
      throw new RangeError('粒子数量须为容量范围内的整数');
    }
    allocateGroupCounts(count, groups);
    if (!['random', 'grid', 'dam'].includes(spawnLayout)) throw new RangeError('初始布局无效');
    if (!Number.isFinite(initialSpeed) || initialSpeed < 0) {
      throw new RangeError('初始速率须为非负有限数');
    }
    if (
      !Number.isFinite(bounds.halfW) || bounds.halfW <= 0 ||
      !Number.isFinite(bounds.halfH) || bounds.halfH <= 0 ||
      !Number.isFinite(bounds.halfD) || bounds.halfD < 0 ||
      (dim === 3 && bounds.halfD === 0)
    ) {
      throw new RangeError('有效世界边界的半尺寸须为正数');
    }

    this.count = count;
    // Reset inactive storage too, so shrinking and later reusing IDs is safe.
    this.posX.fill(0); this.posY.fill(0); this.posZ.fill(0);
    this.velX.fill(0); this.velY.fill(0); this.velZ.fill(0);
    this.accX.fill(0); this.accY.fill(0); this.accZ.fill(0);
    this.dvX.fill(0); this.dvY.fill(0); this.dvZ.fill(0);
    this.mass.fill(1);
    this.localDensity.fill(0);
    this.mem.fill(0); this.nextMem.fill(0);
    this.group.fill(0); this.selected.fill(0);
    this.customR.fill(0); this.customG.fill(0); this.customB.fill(0);
    this.hasCustomColor.fill(0); this.scale.fill(1); this.gridPitch = 16;

    const random = mulberry32(seed);
    for (let id = 0; id < count; id++) {
      this.posX[id] = (random() * 2 - 1) * bounds.halfW;
      this.posY[id] = (random() * 2 - 1) * bounds.halfH;
      this.posZ[id] = dim === 3 ? (random() * 2 - 1) * bounds.halfD : 0;
      const angle = random() * Math.PI * 2;
      const unitZ = dim === 3 ? random() * 2 - 1 : 0;
      const planarSpeed = Math.sqrt(1 - unitZ * unitZ) * initialSpeed;
      this.velX[id] = Math.cos(angle) * planarSpeed;
      this.velY[id] = Math.sin(angle) * planarSpeed;
      this.velZ[id] = dim === 3 ? unitZ * initialSpeed : 0;

    }
    if (spawnLayout !== 'random') {
      this.velX.fill(0); this.velY.fill(0); this.velZ.fill(0);
      const dam = spawnLayout === 'dam';
      const width = bounds.halfW * (dam ? 0.76 : 2);
      const height = bounds.halfH * (dam ? 1.43 : 2);
      const depth = bounds.halfD * (dam ? 1.3 : 2);
      let cols: number, rows: number, layers = 1;
      const side = dim === 2 ? Math.round(Math.sqrt(count)) : Math.round(Math.cbrt(count));
      const exact = !dam && count > 0 && side ** dim === count &&
        Math.abs(bounds.halfW - bounds.halfH) < 1e-6 &&
        (dim === 2 || Math.abs(bounds.halfW - bounds.halfD) < 1e-6);
      if (exact) { cols = rows = side; layers = dim === 3 ? side : 1; }
      else {
        const pitch = dim === 2 ? Math.sqrt(width * height / Math.max(1, count))
          : Math.cbrt(width * height * depth / Math.max(1, count));
        cols = Math.max(1, Math.round(width / pitch));
        rows = dim === 2 ? Math.max(1, Math.ceil(count / cols)) : Math.max(1, Math.round(height / pitch));
        if (dim === 3) layers = Math.max(1, Math.ceil(count / (cols * rows)));
      }
      this.gridPitch = Math.min(width / cols, height / rows, dim === 3 ? depth / layers : Infinity);
      const pitch = this.gridPitch;
      const cx = dam ? -bounds.halfW * 0.5 : 0;
      const cy = dam ? -bounds.halfH * 0.165 : 0;
      const alive = mulberry32(seed ^ 0x27d4eb2d);
      for (let id = 0; id < count; id++) {
        const col = id % cols, row = Math.floor(id / cols) % rows, layer = Math.floor(id / (cols * rows));
        const jitter = () => dam ? (random() - 0.5) * 0.2 : 0;
        this.posX[id] = cx + (col + 0.5 - cols / 2 + jitter()) * pitch;
        this.posY[id] = cy + (row + 0.5 - rows / 2 + jitter()) * pitch;
        this.posZ[id] = dim === 3 ? (layer + 0.5 - layers / 2 + jitter()) * pitch : 0;
        if (!dam) this.mem[id * 4] = alive() < (dim === 2 ? 0.28 : 0.18) ? 1 : 0;
      }
      this.nextMem.set(this.mem);
    }
    this.assignGroups(groups, seed);
  }

  assignGroups(groups: readonly GroupSpec[], seed: number): void {
    const counts = allocateGroupCounts(this.count, groups);
    let offset = 0;
    counts.forEach((n, g) => { this.group.fill(g, offset, offset + n); offset += n; });
    const random = mulberry32(seed ^ 0x517cc1b7);
    for (let i = this.count - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      const previous = this.group[i]; this.group[i] = this.group[j]; this.group[j] = previous;
    }
  }

  clearAccumulators(): void {
    this.accX.fill(0, 0, this.count);
    this.accY.fill(0, 0, this.count);
    this.accZ.fill(0, 0, this.count);
    this.dvX.fill(0, 0, this.count);
    this.dvY.fill(0, 0, this.count);
    this.dvZ.fill(0, 0, this.count);
  }

  enforce2D(): void {
    this.posZ.fill(0, 0, this.count);
    this.velZ.fill(0, 0, this.count);
    this.accZ.fill(0, 0, this.count);
    this.dvZ.fill(0, 0, this.count);
  }

  unflattenZIfFlat(halfD: number, seed: number): void {
    if (!Number.isFinite(halfD) || halfD < 0) {
      throw new RangeError('深度半尺寸须为非负有限数');
    }
    for (let id = 0; id < this.count; id++) {
      if (Math.abs(this.posZ[id]) >= 1e-4) return;
    }
    const random = mulberry32(seed ^ 0x9e3779b9);
    for (let id = 0; id < this.count; id++) {
      this.posZ[id] = (random() * 2 - 1) * halfD * 0.35;
    }
  }
}
