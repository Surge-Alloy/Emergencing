import type { Vec3Like } from './types';

/** Immutable-style math on borrowed scratch slots, valid until the next reset. */
export class PooledVec3 implements Vec3Like {
  constructor(
    private readonly pool: VecPool,
    public x = 0,
    public y = 0,
    public z = 0,
  ) {}

  add(v: Vec3Like): PooledVec3 {
    return this.pool.alloc(this.x + v.x, this.y + v.y, this.z + v.z);
  }

  sub(v: Vec3Like): PooledVec3 {
    return this.pool.alloc(this.x - v.x, this.y - v.y, this.z - v.z);
  }

  scale(s: number): PooledVec3 {
    return this.pool.alloc(this.x * s, this.y * s, this.z * s);
  }

  lenSq(): number {
    return this.x * this.x + this.y * this.y + this.z * this.z;
  }

  len(): number {
    return Math.hypot(this.x, this.y, this.z);
  }

  norm(): PooledVec3 {
    const length = this.len();
    return length > 0 ? this.scale(1 / length) : this.pool.alloc();
  }

  limit(max: number): PooledVec3 {
    const length = this.len();
    if (length === 0 || max <= 0) return this.pool.alloc();
    return length > max ? this.scale(max / length) : this.clone();
  }

  clone(): PooledVec3 {
    return this.pool.alloc(this.x, this.y, this.z);
  }
}

export class VecPool {
  private readonly slots: PooledVec3[] = [];
  private cursor = 0;

  constructor(capacity = 512) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError('VecPool capacity must be a positive integer');
    }
    this.grow(capacity);
  }

  get capacity(): number {
    return this.slots.length;
  }

  reset(): void {
    this.cursor = 0;
  }

  alloc(x = 0, y = 0, z = 0): PooledVec3 {
    // Growth is an exceptional high-water event; subsequent ticks reuse all slots.
    if (this.cursor === this.slots.length) this.grow(this.slots.length * 2);
    const slot = this.slots[this.cursor++];
    slot.x = x;
    slot.y = y;
    slot.z = z;
    return slot;
  }

  private grow(capacity: number): void {
    while (this.slots.length < capacity) this.slots.push(new PooledVec3(this));
  }
}
