import type { ParticleStore } from './particleStore';
import { NeighborBuffer, type SpatialHashGrid } from './spatialGrid';
import type { ColorMode, EmergenceMetrics } from './types';

const probes = new WeakMap<ParticleStore, NeighborBuffer>();
/** The supplied grid must have been built from this store's current positions */
export function computeEmergenceMetrics(store: ParticleStore, grid: SpatialHashGrid, probeRadius: number): EmergenceMetrics {
  if (store.count === 0) return { polarization: 0, meanSpeed: 0, avgNeighbors: 0, clusterIndex: 0 };
  let buffer = probes.get(store);
  if (!buffer) { buffer = new NeighborBuffer(64); probes.set(store, buffer); }
  let ux = 0, uy = 0, uz = 0, speedSum = 0, neighbors = 0;
  for (let id = 0; id < store.count; id++) {
    const x = store.velX[id], y = store.velY[id], z = store.velZ[id];
    const speed = Math.hypot(x, y, z);
    if (speed > 0 && Number.isFinite(speed)) { ux += x / speed; uy += y / speed; uz += z / speed; speedSum += speed; }
    grid.queryWithin(store, id, probeRadius, 64, 15, buffer);
    store.localDensity[id] = buffer.count;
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

const groups = [0x38bdf8, 0xf59e0b, 0x10b981, 0xfb7185];
const speedRamp = [0x1e40af, 0x22d3ee, 0xfbbf24, 0xffffff];
const densityRamp = [0x4338ca, 0x14b8a6, 0xa3e635, 0xfacc15];
function channel(color: number, shift: number): number { return ((color >>> shift) & 255) / 255; }
export function encodeInstanceColors(store: ParticleStore, colorMode: ColorMode, outColors: Float32Array): void {
  if (outColors.length < store.count * 3) throw new RangeError('Color buffer is smaller than particle count');
  for (let id = 0; id < store.count; id++) {
    let a: number, b: number, blend = 0;
    if (colorMode === 'group') a = b = groups[store.group[id] & 3];
    else {
      const ramp = colorMode === 'speed' ? speedRamp : densityRamp;
      const value = colorMode === 'speed' ? Math.hypot(store.velX[id], store.velY[id], store.velZ[id]) / 180 : store.localDensity[id] / 48;
      const t = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0)) * 3;
      const stop = Math.min(2, Math.floor(t));
      a = ramp[stop]; b = ramp[stop + 1]; blend = t - stop;
    }
    for (let c = 0; c < 3; c++) {
      const shift = 16 - 8 * c;
      let value = channel(a, shift) * (1 - blend) + channel(b, shift) * blend;
      if (store.selected[id] === 1) value += ((c === 0 ? 0.9 : 1) - value) * 0.82;
      outColors[id * 3 + c] = value;
    }
  }
}
