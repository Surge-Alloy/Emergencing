import { uniformHeader } from '../rules/wgslRuntime';

export const clearGridShader = uniformHeader + `
@group(0) @binding(6) var<storage, read_write> cellSpan: array<vec2u>;
@group(0) @binding(12) var<storage, read_write> cellCounts: array<u32>;
@group(0) @binding(13) var<storage, read_write> blockSums: array<u32>;
@group(0) @binding(8) var<storage, read_write> accumAcc: array<vec4f>;
@group(0) @binding(9) var<storage, read_write> accumDv: array<vec4f>;
@group(0) @binding(10) var<storage, read_write> visuals: array<vec4f>;

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id < u.nx * u.ny * u.nz) { cellCounts[id] = 0u; cellSpan[id] = vec2u(0u); }
  if (id < 256u) { blockSums[id] = 0u; }
  if (id < u.count && u.displayOnly == 0u) {
    accumAcc[id] = vec4f(0);
    accumDv[id] = vec4f(0);
    visuals[id] = vec4f(-1.0, 0.0, 0.0, 1.0);
  }
}
`;

export const countGridShader = uniformHeader + `
@group(0) @binding(1) var<storage, read> posMass: array<vec4f>;
@group(0) @binding(12) var<storage, read_write> cellCounts: array<atomic<u32>>;
@group(0) @binding(14) var<storage, read_write> particleCellRank: array<vec2u>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id >= u.count) { return; }
  let cell = gridIndex(gridCell(posMass[id].xyz));
  let rank = atomicAdd(&cellCounts[cell], 1u);
  particleCellRank[id] = vec2u(cell, rank);
}
`;

export const scanCellsLocalShader = uniformHeader + `
@group(0) @binding(6) var<storage, read_write> cellSpan: array<vec2u>;
@group(0) @binding(12) var<storage, read> cellCounts: array<u32>;
@group(0) @binding(13) var<storage, read_write> blockSums: array<u32>;
var<workgroup> sharedCounts: array<u32, 256>;
@compute @workgroup_size(256)
fn main(@builtin(local_invocation_id) lid: vec3u, @builtin(workgroup_id) wid: vec3u) {
  let lane = lid.x; let cell = wid.x * 256u + lane; let numCells = u.nx * u.ny * u.nz;
  sharedCounts[lane] = 0u; if (cell < numCells) { sharedCounts[lane] = cellCounts[cell]; } workgroupBarrier();
  for (var stride = 1u; stride < 256u; stride <<= 1u) { let at = (lane + 1u) * stride * 2u - 1u; if (at < 256u) { sharedCounts[at] += sharedCounts[at - stride]; } workgroupBarrier(); }
  if (lane == 255u) { blockSums[wid.x] = sharedCounts[255]; sharedCounts[255] = 0u; } workgroupBarrier();
  for (var stride = 128u; stride > 0u; stride >>= 1u) { let at = (lane + 1u) * stride * 2u - 1u; if (at < 256u) { let t = sharedCounts[at - stride]; sharedCounts[at - stride] = sharedCounts[at]; sharedCounts[at] += t; } workgroupBarrier(); }
  if (cell < numCells) { cellSpan[cell] = vec2u(sharedCounts[lane], sharedCounts[lane] + cellCounts[cell]); }
}
`;

export const scanBlocksPrefixShader = uniformHeader + `
@group(0) @binding(13) var<storage, read_write> blockSums: array<u32>;
var<workgroup> sharedBlocks: array<u32, 256>;
@compute @workgroup_size(256)
fn main(@builtin(local_invocation_id) lid: vec3u) {
  let lane = lid.x; sharedBlocks[lane] = blockSums[lane]; workgroupBarrier();
  for (var stride = 1u; stride < 256u; stride <<= 1u) { let at = (lane + 1u) * stride * 2u - 1u; if (at < 256u) { sharedBlocks[at] += sharedBlocks[at - stride]; } workgroupBarrier(); }
  if (lane == 255u) { sharedBlocks[255] = 0u; } workgroupBarrier();
  for (var stride = 128u; stride > 0u; stride >>= 1u) { let at = (lane + 1u) * stride * 2u - 1u; if (at < 256u) { let t = sharedBlocks[at - stride]; sharedBlocks[at - stride] = sharedBlocks[at]; sharedBlocks[at] += t; } workgroupBarrier(); }
  blockSums[lane] = sharedBlocks[lane];
}
`;

export const scanBlocksAddShader = uniformHeader + `
@group(0) @binding(6) var<storage, read_write> cellSpan: array<vec2u>;
@group(0) @binding(13) var<storage, read> blockSums: array<u32>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let cell = gid.x; if (cell >= u.nx * u.ny * u.nz) { return; }
  let block = cell / 256u; cellSpan[cell] += vec2u(blockSums[block]);
}
`;

export const scatterGridShader = uniformHeader + `
@group(0) @binding(1) var<storage, read> posMass: array<vec4f>;
@group(0) @binding(6) var<storage, read> cellSpan: array<vec2u>;
@group(0) @binding(7) var<storage, read_write> sortedPosId: array<vec4f>;
@group(0) @binding(14) var<storage, read> particleCellRank: array<vec2u>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) { let id = gid.x; if (id >= u.count) { return; } let cr = particleCellRank[id]; sortedPosId[cellSpan[cr.x].x + cr.y] = vec4f(posMass[id].xyz, bitcast<f32>(id)); }
`;

export const integrateShader = uniformHeader + `
@group(0) @binding(1) var<storage, read_write> posMass: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> velPad: array<vec4f>;
@group(0) @binding(8) var<storage, read> accumAcc: array<vec4f>;
@group(0) @binding(9) var<storage, read> accumDv: array<vec4f>;

fn safe(v: f32) -> f32 { return select(0.0, v, finiteValue(v)); }
fn axis(p: f32, v: f32, h: f32) -> vec2f {
  let nextPos = safe(safe(p) + v * u.dt);
  if (abs(nextPos) <= h) { return vec2f(nextPos, v); }
  let width = 2.0 * h;
  let section = floor((nextPos + h) / width);
  let offset = (((nextPos + h) % width) + width) % width;
  if (u.boundary == 0u) { return vec2f(offset - h, v); }
  let signFactor = select(1.0, -1.0, abs(section % 2.0) == 1.0);
  return vec2f(offset - h, v * pow(0.9, abs(section))) * signFactor;
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id >= u.count) { return; }
  let p = posMass[id];
  let nextVel = (velPad[id].xyz + accumAcc[id].xyz * u.dt + accumDv[id].xyz) * max(0.0, 1.0 - u.damping * u.dt);
  var v = planar(vec3f(safe(nextVel.x), safe(nextVel.y), safe(nextVel.z)));
  let speed = length(v);
  if (speed > u.maxSpeed) { v *= u.maxSpeed / speed; }
  let x = axis(p.x, v.x, u.halfW);
  let y = axis(p.y, v.y, u.halfH);
  var z = vec2f(0);
  if (u.dim == 3u) { z = axis(p.z, v.z, u.halfD); }
  posMass[id] = vec4f(x.x, y.x, z.x, p.w);
  velPad[id] = vec4f(x.y, y.y, z.y, 0.0);
}
`;

// Display encoding stays in VRAM.  The host only receives the compact metrics
// buffer when it explicitly asks for telemetry.
export const encodeColorsShader = `
struct ColorUniform {
  mode: u32,
  count: u32,
  speedP5: f32,
  speedP95: f32,
  densityP5: f32,
  densityP95: f32,
  groups: array<vec4f, 8>,
  speedRamp: array<vec4f, 4>,
  densityRamp: array<vec4f, 4>,
}
@group(0) @binding(0) var<uniform> c: ColorUniform;
@group(0) @binding(1) var<storage, read> posMass: array<vec4f>;
@group(0) @binding(2) var<storage, read> velPad: array<vec4f>;
@group(0) @binding(5) var<storage, read> particleMeta: array<u32>;
@group(0) @binding(10) var<storage, read> visuals: array<vec4f>;
@group(0) @binding(17) var<storage, read_write> renderVisuals: array<vec4f>;

fn ramp(r: array<vec4f, 4>, t: f32) -> vec3f {
  let q = clamp(t, 0.0, 1.0) * 3.0;
  let i = min(2u, u32(q));
  let f = q - f32(i);
  return mix(r[i].xyz, r[i + 1u].xyz, f);
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id >= c.count) { return; }
  let meta = particleMeta[id];
  let groupId = min(7u, meta & 255u);
  var rgb = c.groups[groupId].xyz;
  var scale = 1.0;
  if (c.mode == 1u) {
    let speed = length(velPad[id].xyz);
    let q = (speed - c.speedP5) / max(0.0001, c.speedP95 - c.speedP5);
    rgb = ramp(c.speedRamp, q); scale = 0.8 + 0.45 * clamp(q, 0.0, 1.0);
  } else if (c.mode == 2u) {
    let density = abs(posMass[id].w);
    let q = (density - c.densityP5) / max(0.0001, c.densityP95 - c.densityP5);
    rgb = ramp(c.densityRamp, q); scale = 0.8 + 0.45 * clamp(q, 0.0, 1.0);
  } else if (c.mode == 3u && visuals[id].x >= 0.0) {
    rgb = visuals[id].xyz; scale = visuals[id].w;
  }
  if ((meta & 256u) != 0u) { rgb = mix(rgb, vec3f(0.9, 1.0, 1.0), 0.82); }
  renderVisuals[id] = vec4f(rgb, max(0.08, scale));
}
`;

export const metricsHistogramShader = `
@group(0) @binding(0) var<storage, read> values: array<f32>;
@group(0) @binding(1) var<storage, read_write> histBins: array<atomic<u32>, 128>;
@group(0) @binding(2) var<uniform> count: u32;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id >= count) { return; }
  let bin = min(127u, u32(clamp(values[id], 0.0, 0.99999) * 128.0));
  atomicAdd(&histBins[bin], 1u);
}
`;

export const metricsScanShader = `
@group(0) @binding(0) var<storage, read> histBins: array<atomic<u32>, 128>;
@group(0) @binding(1) var<storage, read_write> metrics: array<vec4f>;
@compute @workgroup_size(128)
fn main(@builtin(local_invocation_id) lid: vec3u) {
  if (lid.x == 0u) { metrics[0] = vec4f(0.0, 1.0, 0.0, 0.0); }
}
`;

export const metricsProbeShader = `
struct Metrics { polarization: f32, avgNeighbors: f32, meanSpeed: f32, clusterIndex: f32, colorMin: f32, colorMax: f32, _pad0: vec2f }
@group(0) @binding(0) var<storage, read> posMass: array<vec4f>;
@group(0) @binding(1) var<storage, read> velPad: array<vec4f>;
@group(0) @binding(2) var<storage, read> cellSpan: array<vec2u>;
@group(0) @binding(3) var<storage, read_write> histBins: array<atomic<u32>, 128>;
@group(0) @binding(4) var<storage, read_write> cdf: array<u32, 128>;
@group(0) @binding(5) var<storage, read_write> metrics: Metrics;
@group(0) @binding(6) var<uniform> count: u32;
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id < count) { atomicAdd(&histBins[min(127u, u32(length(velPad[id].xyz) * 8.0))], 1u); }
  workgroupBarrier();
  if (id == 0u) {
    var sum = 0u; var p5 = 0u; var p95 = 0u;
    for (var i = 0u; i < 128u; i++) { sum += atomicLoad(&histBins[i]); cdf[i] = sum; if (sum * 100u < count * 5u) { p5 = i; } if (sum * 100u < count * 95u) { p95 = i; } }
    metrics.colorMin = f32(p5) / 128.0; metrics.colorMax = f32(p95) / 128.0;
    metrics.avgNeighbors = 0.0;
  }
}
`;

// Reduce the integrated state before color rules without an extra host round trip
export const globalsStage1Shader = uniformHeader + `
@group(0) @binding(1) var<storage, read> posMass: array<vec4f>;
@group(0) @binding(2) var<storage, read> velPad: array<vec4f>;
@group(0) @binding(5) var<storage, read> particleMeta: array<u32>;
@group(0) @binding(15) var<storage, read_write> partialGlobals: array<vec4f>;
var<workgroup> sums: array<array<vec4f, 12>, 256>;

@compute @workgroup_size(256)
fn main(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) wid: vec3u) {
  for (var i = wid.x * 256u + lane; i < u.count; i += 256u * 256u) {
    let g = 2u + (particleMeta[i] & 255u);
    let p = vec4f(posMass[i].xyz, 1.0);
    sums[lane][0] += p;
    sums[lane][1] += vec4f(velPad[i].xyz, 1.0);
    sums[lane][g] += p;
  }
  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    workgroupBarrier();
    if (lane < stride) {
    for (var j = 0u; j < 12u; j++) { sums[lane][j] += sums[lane + stride][j]; }
    }
  }
  workgroupBarrier();
  if (lane < 12u) { partialGlobals[wid.x * 12u + lane] = sums[0][lane]; }
}
`;

export const globalsStage2Shader = uniformHeader + `
@group(0) @binding(6) var<storage, read> cellSpan: array<vec2u>;
@group(0) @binding(11) var<storage, read_write> globals: array<vec4f>;
@group(0) @binding(15) var<storage, read> partialGlobals: array<vec4f>;
var<workgroup> sums: array<array<vec4f, 12>, 256>;
var<workgroup> occupancy: array<vec4f, 256>;
@compute @workgroup_size(256)
fn main(@builtin(local_invocation_index) lane: u32) {
  let numWg = max(1u, (u.count + 255u) / 256u); var local: array<vec4f, 12>;
  for (var i = lane; i < numWg; i += 256u) { for (var j = 0u; j < 12u; j++) { local[j] += partialGlobals[i * 12u + j]; } }
  for (var j = 0u; j < 12u; j++) { sums[lane][j] = local[j]; }
  var occ = vec4f(0);
  for (var cell = lane; cell < u.nx * u.ny * u.nz; cell += 256u) { let n = f32(cellSpan[cell].y - cellSpan[cell].x); occ += vec4f(n, n * n, 1.0, 0.0); }
  occupancy[lane] = occ; workgroupBarrier();
  for (var stride = 128u; stride > 0u; stride >>= 1u) { if (lane < stride) { for (var j = 0u; j < 12u; j++) { sums[lane][j] += sums[lane + stride][j]; } occupancy[lane] += occupancy[lane + stride]; } workgroupBarrier(); }
  if (lane == 0u) {
    let total = max(1.0, sums[0][0].w); globals[0] = vec4f(sums[0][0].xyz / total, 0.0); globals[1] = vec4f(sums[0][1].xyz / total, 0.0);
    for (var g = 0u; g < 8u; g++) { let s = sums[0][2u + g]; globals[2u + g] = vec4f(s.xyz / max(1.0, s.w), 0.0); }
    let unit = sums[0][10]; let mean = occupancy[0].x / max(1.0, occupancy[0].z); let variance = max(0.0, occupancy[0].y / max(1.0, occupancy[0].z) - mean * mean);
    globals[10] = vec4f(length(unit.xyz) / total, 0.0, unit.w / total, variance / max(mean, 0.0001));
  }
}
`;
