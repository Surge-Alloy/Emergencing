import { ParticleStore } from '../engine/particleStore';
import { NeighborBuffer, SpatialHashGrid } from '../engine/spatialGrid';
import type { Dimension, RuleLanguage, RuleParamSpec, Vec3Like, WorldConfig } from '../engine/types';
import { VecPool, PooledVec3 } from '../engine/vecPool';

export type { RuleLanguage, RuleParamSpec } from '../engine/types';
export type ParamFn = (key: string, defaultValue: number, min?: number, max?: number, step?: number) => number;
export type ExecutableRuleFn = (p: ParticleCursor, ctx: RuleContext, param: ParamFn) => void;
export interface ExecutableRule { execute: ExecutableRuleFn }
export interface RuleCompileResult {
  ok: boolean;
  params: RuleParamSpec[];
  error?: string;
  errorLine?: number;
  execute?: ExecutableRuleFn;
}
export interface RuleCompilerPlugin {
  readonly language: RuleLanguage;
  compile(source: string): RuleCompileResult;
}

// Do not let finite JS numbers overflow Float32 accumulator or memory storage.
const f32 = (v: number) => Number.isFinite(v) && Number.isFinite(Math.fround(v));

/** Flyweight cursor: snapshot reads and accumulator-only mutations */
export class ParticleCursor {
  private index = 0;
  private dimension: Dimension = 2;
  constructor(private readonly store: ParticleStore, private readonly pool: VecPool) {}
  /** @internal Rebound by the world before each invocation */
  bind(id: number, dim: Dimension): void { this.index = id; this.dimension = dim; }
  get id(): number { return this.index; }
  get group(): number { return this.store.group[this.id]; }
  get selected(): boolean { return this.store.selected[this.id] === 1; }
  get x(): number { return this.store.posX[this.id]; }
  get y(): number { return this.store.posY[this.id]; }
  get z(): number { return this.dimension === 3 ? this.store.posZ[this.id] : 0; }
  get vx(): number { return this.store.velX[this.id]; }
  get vy(): number { return this.store.velY[this.id]; }
  get vz(): number { return this.dimension === 3 ? this.store.velZ[this.id] : 0; }
  get mass(): number { return this.store.mass[this.id]; }
  get speed(): number { return Math.hypot(this.vx, this.vy, this.vz); }
  get pos(): PooledVec3 { return this.pool.alloc(this.x, this.y, this.z); }
  get vel(): PooledVec3 { return this.pool.alloc(this.vx, this.vy, this.vz); }
  getMem(slot: number): number { return this.store.mem[this.id * 4 + (slot & 3)]; }
  setMem(slot: number, value: number): void {
    if (f32(value)) this.store.nextMem[this.id * 4 + (slot & 3)] = value;
  }
  private accumulate(x: Float32Array, y: Float32Array, z: Float32Array, a: number, b: number, c: number): void {
    const id = this.id;
    if (f32(a) && f32(x[id] + a)) x[id] += a;
    if (f32(b) && f32(y[id] + b)) y[id] += b;
    if (this.dimension === 2) z[id] = 0;
    else if (f32(c) && f32(z[id] + c)) z[id] += c;
  }
  addForce(fx: number, fy: number, fz = 0): void {
    if (!(this.mass > 0) || !Number.isFinite(this.mass)) return;
    this.addAccel(fx / this.mass, fy / this.mass, fz / this.mass);
  }
  addForceVec(v: Vec3Like, scale = 1): void { this.addForce(v.x * scale, v.y * scale, v.z * scale); }
  addAccel(ax: number, ay: number, az = 0): void {
    this.accumulate(this.store.accX, this.store.accY, this.store.accZ, ax, ay, az);
  }
  addAccelVec(v: Vec3Like, scale = 1): void { this.addAccel(v.x * scale, v.y * scale, v.z * scale); }
  addVel(dvx: number, dvy: number, dvz = 0): void {
    this.accumulate(this.store.dvX, this.store.dvY, this.store.dvZ, dvx, dvy, dvz);
  }
  private steer(x: number, y: number, z: number, gain: number, maxAccel: number): void {
    x *= gain; y *= gain; z = this.dimension === 3 ? z * gain : 0;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(maxAccel) || maxAccel < 0) return;
    const length = Math.hypot(x, y, z);
    const scale = length > maxAccel ? maxAccel / length : 1;
    this.addAccel(x * scale, y * scale, z * scale);
  }
  steerToward(target: Vec3Like, gain = 1, maxAccel = 80): void {
    this.steer(target.x - this.x, target.y - this.y, target.z - this.z, gain, maxAccel);
  }
  steerVelocity(desiredVel: Vec3Like, gain = 1, maxAccel = 80): void {
    this.steer(desiredVel.x - this.vx, desiredVel.y - this.vy, desiredVel.z - this.vz, gain, maxAccel);
  }
  repelFrom(target: Vec3Like, strength = 50, minDist = 2): void {
    const x = this.x - target.x, y = this.y - target.y, z = this.dimension === 3 ? this.z - target.z : 0;
    const length = Math.hypot(x, y, z);
    if (length === 0 || !Number.isFinite(length) || !Number.isFinite(minDist)) return;
    const scale = strength / Math.max(length * length, minDist * minDist) / length;
    this.addAccel(x * scale, y * scale, z * scale);
  }
  damp(rate: number): void { this.addAccel(-this.vx * rate, -this.vy * rate, -this.vz * rate); }
}

/** A borrowed query result, stable until the next particle invocation */
export class NeighborView {
  private self = 0;
  private dim: Dimension = 2;
  constructor(private readonly store: ParticleStore, private readonly pool: VecPool, readonly buffer: NeighborBuffer) {}
  /** @internal */
  bind(id: number, dim: Dimension): void { this.self = id; this.dim = dim; }
  get count(): number { return this.buffer.count; }
  private check(i: number): void {
    if (!Number.isInteger(i) || i < 0 || i >= this.count) throw new RangeError('[NEIGHBOR] Index out of range');
  }
  id(i: number): number { this.check(i); return this.buffer.ids[i]; }
  dist(i: number): number { this.check(i); return Math.sqrt(this.buffer.distSq[i]); }
  group(i: number): number { return this.store.group[this.id(i)]; }
  x(i: number): number { this.check(i); return this.store.posX[this.self] + this.buffer.dx[i]; }
  y(i: number): number { this.check(i); return this.store.posY[this.self] + this.buffer.dy[i]; }
  z(i: number): number { this.check(i); return this.dim === 3 ? this.store.posZ[this.self] + this.buffer.dz[i] : 0; }
  vx(i: number): number { return this.store.velX[this.id(i)]; }
  vy(i: number): number { return this.store.velY[this.id(i)]; }
  vz(i: number): number { const id = this.id(i); return this.dim === 3 ? this.store.velZ[id] : 0; }
  dirTo(i: number): PooledVec3 {
    this.check(i);
    const { dx, dy, dz } = this.buffer;
    const z = this.dim === 3 ? dz[i] : 0;
    const length = Math.hypot(dx[i], dy[i], z);
    return length > 0 ? this.pool.alloc(dx[i] / length, dy[i] / length, z / length) : this.pool.alloc();
  }
  meanPos(): PooledVec3 {
    let x = 0, y = 0, z = 0;
    for (let i = 0; i < this.count; i++) { x += this.buffer.dx[i]; y += this.buffer.dy[i]; z += this.buffer.dz[i]; }
    const n = this.count || 1;
    return this.pool.alloc(this.store.posX[this.self] + x / n, this.store.posY[this.self] + y / n,
      this.dim === 3 ? this.store.posZ[this.self] + z / n : 0);
  }
  meanVel(): PooledVec3 {
    let x = 0, y = 0, z = 0;
    for (let i = 0; i < this.count; i++) {
      const id = this.buffer.ids[i]; x += this.store.velX[id]; y += this.store.velY[id];
      if (this.dim === 3) z += this.store.velZ[id];
    }
    const n = this.count || 1;
    return this.pool.alloc(x / n, y / n, z / n);
  }
  separationVec(comfortDist = Infinity): PooledVec3 {
    let x = 0, y = 0, z = 0;
    if (!(comfortDist >= 0)) return this.pool.alloc();
    for (let i = 0; i < this.count; i++) {
      if (this.buffer.distSq[i] > comfortDist * comfortDist) continue;
      const scale = 1 / Math.max(this.buffer.distSq[i], 1e-3);
      x -= this.buffer.dx[i] * scale; y -= this.buffer.dy[i] * scale;
      if (this.dim === 3) z -= this.buffer.dz[i] * scale;
    }
    return this.pool.alloc(x, y, z);
  }
}

export class RuleContext {
  readonly G0 = 1; readonly G1 = 2; readonly G2 = 4; readonly G3 = 8; readonly ALL = 15;
  private config!: WorldConfig;
  private particleId = 0;
  private tickValue = 0;
  private timeValue = 0;
  private randomState = 0;
  private queryIndex = 0;
  private readonly views: NeighborView[] = [];
  constructor(private readonly store: ParticleStore, private readonly grid: SpatialHashGrid, private readonly pool: VecPool) {}
  /** @internal No random stream depends on particle traversal order */
  bind(id: number, config: WorldConfig, tick: number, time: number): void {
    this.particleId = id; this.config = config; this.tickValue = tick; this.timeValue = time; this.queryIndex = 0;
    this.randomState = (config.seed ^ Math.imul(tick + 1, 0x9e3779b9) ^ Math.imul(id + 1, 0x85ebca6b)) | 0;
  }
  get dt(): number { return this.config.dt; }
  get time(): number { return this.timeValue; }
  get tick(): number { return this.tickValue; }
  get dim(): Dimension { return this.config.dim; }
  get count(): number { return this.store.count; }
  get bounds(): Readonly<WorldConfig['bounds']> { return this.config.bounds; }
  private view(requested: number): NeighborView {
    const capacity = Math.max(1, Math.min(this.store.capacity, Math.floor(requested) || 1));
    let view = this.views[this.queryIndex];
    if (!view || view.buffer.capacity < capacity) {
      view = new NeighborView(this.store, this.pool, new NeighborBuffer(capacity));
      this.views[this.queryIndex] = view;
    }
    this.queryIndex++;
    view.bind(this.particleId, this.dim);
    return view;
  }
  nearest(k: number, maxRadius = 120, groupMask = 15): NeighborView {
    const view = this.view(k);
    this.grid.queryNearest(this.store, this.particleId, k, maxRadius, groupMask, view.buffer);
    return view;
  }
  within(radius: number, maxCount = 48, groupMask = 15): NeighborView {
    const view = this.view(maxCount);
    this.grid.queryWithin(this.store, this.particleId, radius, maxCount, groupMask, view.buffer);
    return view;
  }
  vec(x = 0, y = 0, z = 0): PooledVec3 { return this.pool.alloc(x, y, z); }
  rand(): number {
    this.randomState = (this.randomState + 0x6d2b79f5) | 0;
    let value = Math.imul(this.randomState ^ (this.randomState >>> 15), 1 | this.randomState);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  }
}

