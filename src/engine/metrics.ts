import type { ParticleStore } from './particleStore';
import { NeighborBuffer, type SpatialHashGrid } from './spatialGrid';
import { DEFAULT_GROUPS, type ColorMode, type EmergenceMetrics, type GroupSpec } from './types';

const probes = new WeakMap<ParticleStore, NeighborBuffer>();
/** The supplied grid must have been built from this store's current positions */
export function computeEmergenceMetrics(store: ParticleStore, grid: SpatialHashGrid, probeRadius: number): EmergenceMetrics {
  if (store.count === 0) return { polarization: 0, meanSpeed: 0, avgNeighbors: 0, clusterIndex: 0 };
  let buffer = probes.get(store);
  if (!buffer) { buffer = new NeighborBuffer(store.capacity); probes.set(store, buffer); }
  let ux = 0, uy = 0, uz = 0, speedSum = 0, neighbors = 0;
  for (let id = 0; id < store.count; id++) {
    const x = store.velX[id], y = store.velY[id], z = store.velZ[id];
    const speed = Math.hypot(x, y, z);
    if (speed > 0 && Number.isFinite(speed)) { ux += x / speed; uy += y / speed; uz += z / speed; speedSum += speed; }
    grid.queryWithin(store, id, probeRadius, store.count, 255, buffer);
    let rho = 0;
    for (let k = 0; k < buffer.count; k++) rho += probeRadius > 0 ? Math.max(0, 1 - Math.sqrt(buffer.distSq[k]) / probeRadius) : 1;
    store.localDensity[id] = rho;
    neighbors += buffer.count;
  }
  // Include empty cells in the active grid domain, not the unused table tail.
  // Omitting empty cells would give a biased, non-Poisson occupancy statistic.
  const cells = grid.nx * grid.ny * grid.nz;
  const mean = store.count / cells;
  let variance = 0;
  for (let cell = 0; cell < cells; cell++) {
    let occupancy = 0;
    for (let id = grid.cellHead[cell]; id !== -1; id = grid.next[id]) occupancy++;
    variance += (occupancy - mean) ** 2;
  }
  return { polarization: Math.min(1, Math.hypot(ux, uy, uz) / store.count), meanSpeed: speedSum / store.count,
    avgNeighbors: neighbors / store.count, clusterIndex: variance / cells / mean };
}

const speedRamp = [0x1e40af, 0x22d3ee, 0xfbbf24, 0xffffff];
const densityRamp = [0x4338ca, 0x14b8a6, 0xa3e635, 0xfacc15];
function channel(color: number, shift: number): number { return ((color >>> shift) & 255) / 255; }
interface ColorScratch { values: Float32Array; histogram: Uint32Array; prefix: Uint32Array }
const colorScratch = new WeakMap<ParticleStore, ColorScratch>();
const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
export function encodeInstanceColors(store: ParticleStore, colorMode: ColorMode, outColors: Float32Array,
  groups: readonly GroupSpec[] = DEFAULT_GROUPS): { min: number; max: number } {
  if (outColors.length < store.count * 3) throw new RangeError('颜色缓冲容量小于粒子数量');
  let scratch = colorScratch.get(store);
  if (!scratch) {
    scratch = { values: new Float32Array(store.capacity), histogram: new Uint32Array(128), prefix: new Uint32Array(128) };
    colorScratch.set(store, scratch);
  }
  const { values, histogram, prefix } = scratch;
  const dynamic = colorMode === 'speed' || colorMode === 'density';
  let minVal = Infinity, maxVal = -Infinity;
  if (dynamic) {
    for (let id = 0; id < store.count; id++) {
      const raw = colorMode === 'speed' ? Math.hypot(store.velX[id], store.velY[id], store.velZ[id]) : store.localDensity[id];
      values[id] = Number.isFinite(raw) && Number.isFinite(Math.fround(raw)) ? raw : 0;
      minVal = Math.min(minVal, values[id]); maxVal = Math.max(maxVal, values[id]);
    }
  }
  if (store.count === 0) minVal = maxVal = 0;
  // Values are already Float32, so only identical samples form a constant field
  const balanced = !dynamic || maxVal === minVal;
  let p5 = minVal, p95 = maxVal;
  const binOf = (value: number) => Math.min(127, Math.max(0, Math.floor((value - minVal) / (maxVal - minVal) * 128)));
  if (dynamic && !balanced) {
    histogram.fill(0);
    for (let id = 0; id < store.count; id++) histogram[binOf(values[id])]++;
    let total = 0;
    for (let bin = 0; bin < 128; bin++) { prefix[bin] = total; total += histogram[bin]; }
    const percentile = (q: number) => {
      for (let bin = 0; bin < 128; bin++) {
        if (prefix[bin] + histogram[bin] >= Math.max(1, Math.ceil(q * store.count))) return minVal + bin / 127 * (maxVal - minVal);
      }
      return maxVal;
    };
    p5 = percentile(0.05); p95 = percentile(0.95);
    if (p95 <= p5) { p5 = minVal; p95 = maxVal; }
  }
  const palette = (groups.length ? groups : DEFAULT_GROUPS).map(g => Number.parseInt(g.color.slice(1), 16));
  for (let id = 0; id < store.count; id++) {
    let a: number, b: number, blend = 0;
    if (!dynamic) a = b = palette[store.group[id] % palette.length];
    else {
      let t = 0.5;
      if (!balanced) {
        const bin = binOf(values[id]);
        const q = (prefix[bin] + 0.5 * histogram[bin]) / store.count;
        const lin = clamp01((values[id] - p5) / (p95 - p5));
        t = 0.65 * q + 0.35 * lin;
      }
      const ramp = colorMode === 'speed' ? speedRamp : densityRamp;
      const at = clamp01(t) * 3, stop = Math.min(2, Math.floor(at));
      a = ramp[stop]; b = ramp[stop + 1]; blend = at - stop;
    }
    for (let c = 0; c < 3; c++) {
      const shift = 16 - 8 * c;
      let value = channel(a, shift) * (1 - blend) + channel(b, shift) * blend;
      if (colorMode === 'rule' && store.hasCustomColor[id] === 1) value = c === 0 ? store.customR[id] : c === 1 ? store.customG[id] : store.customB[id];
      if (store.selected[id] === 1) value += ((c === 0 ? 0.9 : 1) - value) * 0.82;
      outColors[id * 3 + c] = value;
    }
  }
  return dynamic ? { min: p5 || 0, max: p95 || 0 } : { min: 0, max: 1 };
}
