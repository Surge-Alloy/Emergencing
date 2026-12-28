import type { Dimension, WorldBounds } from './types';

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
  mem: Float32Array;
  nextMem: Float32Array;
  readonly group: Uint8Array;
  readonly selected: Uint8Array;

  constructor(capacity = 16384) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError('ParticleStore capacity must be a positive integer');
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
  }

  resetSeeded(
    count: number, seed: number, dim: Dimension, bounds: WorldBounds,
    initialSpeed = 20, groupCount = 4,
  ): void {
    if (!Number.isInteger(count) || count < 0 || count > this.capacity) {
      throw new RangeError('Particle count must be an integer within capacity');
    }
    if (!Number.isInteger(groupCount) || groupCount < 1 || groupCount > 4) {
      throw new RangeError('Group count must be an integer from 1 to 4');
    }
    if (!Number.isFinite(initialSpeed) || initialSpeed < 0) {
      throw new RangeError('Initial speed must be finite and non-negative');
    }
    if (
      !Number.isFinite(bounds.halfW) || bounds.halfW <= 0 ||
      !Number.isFinite(bounds.halfH) || bounds.halfH <= 0 ||
      !Number.isFinite(bounds.halfD) || bounds.halfD < 0 ||
      (dim === 3 && bounds.halfD === 0)
    ) {
      throw new RangeError('World bounds must have positive active half extents');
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
      this.group[id] = id % groupCount;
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
      throw new RangeError('Half depth must be finite and non-negative');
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
