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
  _ = u.count;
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
export const densityProbeShader = uniformHeader + `
@group(0) @binding(1) var<storage, read> posMass: array<vec4f>;
@group(0) @binding(6) var<storage, read> cellSpan: array<vec2u>;
@group(0) @binding(7) var<storage, read> sortedPosId: array<vec4f>;
@group(0) @binding(16) var<storage, read_write> localDensity: array<vec2f>;
fn delta(a:f32,b:f32,h:f32)->f32 { var d=a-b; if(u.boundary==0u){let w=2.0*h;if(d>h){d-=w;}else if(d < -h){d+=w;}} return d; }
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid:vec3u){let id=gid.x;if(id>=u.count){return;}let p=posMass[id].xyz;let center=gridCell(p);let rx=min(i32(u.nx),i32(ceil(60.0/u.cellW)));let ry=min(i32(u.ny),i32(ceil(60.0/u.cellH)));let rz=select(0,min(i32(u.nz),i32(ceil(60.0/max(u.cellD,1e-6)))),u.dim==3u);var rho=0.0;var neighbors=0.0;
for(var z=-rz;z<=rz;z++){for(var y=-ry;y<=ry;y++){for(var x=-rx;x<=rx;x++){var cell=center+vec3i(x,y,z);if(u.boundary==0u){cell=((cell%gridSize())+gridSize())%gridSize();}else if(any(cell<vec3i(0))||any(cell>=gridSize())){continue;}let span=cellSpan[gridIndex(cell)];let len=span.y-span.x;let samples=min(64u,len);if(samples==0u){continue;}let weight=f32(len)/f32(samples);for(var k=0u;k<samples;k++){let at=span.x+k*len/samples;let other=bitcast<u32>(sortedPosId[at].w);if(other==id){continue;}let q=sortedPosId[at].xyz;let d=vec3f(delta(q.x,p.x,u.halfW),delta(q.y,p.y,u.halfH),select(0.0,delta(q.z,p.z,u.halfD),u.dim==3u));let dist=length(d);if(dist<=60.0){rho+=max(0.0,1.0-dist/60.0)*weight;neighbors+=weight;}}}}}localDensity[id]=vec2f(rho,neighbors);}
`;

export const telemetryStatsShader = uniformHeader + `
struct ColorUniform { header: vec4u, groups: array<vec4f,8> }
struct Metrics { values: array<vec4f,4> }
@group(0) @binding(2) var<storage,read> velPad:array<vec4f>;
@group(0) @binding(6) var<storage,read> cellSpan:array<vec2u>;
@group(0) @binding(16) var<storage,read> localDensity:array<vec2f>;
@group(0) @binding(18) var<uniform> c:ColorUniform;
@group(0) @binding(19) var<storage,read_write> metrics:Metrics;
@group(0) @binding(20) var<storage,read_write> colorStats:array<f32>;
var<workgroup> sums:array<vec4f,256>;var<workgroup> neighborSums:array<f32,256>;var<workgroup> occupancy:array<vec2f,256>;var<workgroup> bins:array<atomic<u32>,128>;var<workgroup> prefix:array<u32,128>;var<workgroup> mins:array<f32,256>;var<workgroup> maxs:array<f32,256>;
@compute @workgroup_size(256)
fn main(@builtin(local_invocation_index) lane:u32){if(lane<128u){atomicStore(&bins[lane],0u);}var sum=vec4f(0.0);var nb=0.0;var lo=1e30;var hi=-1e30;for(var i=lane;i<u.count;i+=256u){let v=velPad[i].xyz;let spd=length(v);let unit=select(vec3f(0.0),v/spd,spd>1e-6);sum+=vec4f(unit,spd);nb+=localDensity[i].y;let value=select(spd,localDensity[i].x,c.header.x==2u);lo=min(lo,value);hi=max(hi,value);}sums[lane]=sum;neighborSums[lane]=nb;mins[lane]=lo;maxs[lane]=hi;var occ=0.0;var occ2=0.0;for(var cell=lane;cell<u.nx*u.ny*u.nz;cell+=256u){let n=f32(cellSpan[cell].y-cellSpan[cell].x);occ+=n;occ2+=n*n;}occupancy[lane]=vec2f(occ,occ2);workgroupBarrier();
for(var stride=128u;stride>0u;stride>>=1u){if(lane<stride){sums[lane]+=sums[lane+stride];neighborSums[lane]+=neighborSums[lane+stride];mins[lane]=min(mins[lane],mins[lane+stride]);maxs[lane]=max(maxs[lane],maxs[lane+stride]);occupancy[lane]+=occupancy[lane+stride];}workgroupBarrier();}
let range=maxs[0]-mins[0];for(var i=lane;i<u.count;i+=256u){let value=select(length(velPad[i].xyz),localDensity[i].x,c.header.x==2u);let bin=select(64u,min(127u,u32(clamp((value-mins[0])/max(range,1e-30),0.0,0.999999)*128.0)),range>0.0);atomicAdd(&bins[bin],1u);}workgroupBarrier();
if(lane==0u){let n=max(1.0,f32(u.count));let cells=max(1.0,f32(u.nx*u.ny*u.nz));let mean=f32(u.count)/cells;let variance=max(0.0,occupancy[0].y/cells-mean*mean);var below=0u;var p5=mins[0];var p95=maxs[0];var found5=false;var found95=false;let target5=max(1u,u32(ceil(0.05*n)));let target95=max(1u,u32(ceil(0.95*n)));for(var b=0u;b<128u;b++){prefix[b]=below;let amount=atomicLoad(&bins[b]);below+=amount;let value=mins[0]+f32(b)/127.0*range;if(!found5&&below>=target5){p5=value;found5=true;}if(!found95&&below>=target95){p95=value;found95=true;}}if(p95<=p5){p5=mins[0];p95=maxs[0];}metrics.values[0]=vec4f(min(1.0,length(sums[0].xyz)/n),neighborSums[0]/n,sums[0].w/n,variance/max(mean,0.0001));metrics.values[1]=select(vec4f(0.0,1.0,0.0,0.0),vec4f(p5,p95,0.0,0.0),c.header.x==1u||c.header.x==2u);colorStats[0]=mins[0];colorStats[1]=maxs[0];colorStats[2]=p5;colorStats[3]=p95;for(var b=0u;b<128u;b++){colorStats[4u+b]=f32(atomicLoad(&bins[b]));colorStats[132u+b]=f32(prefix[b]);}}
}
`;

export const encodeColorsShader = `
struct ColorUniform { header: vec4u, groups: array<vec4f,8> }
const SPEED_RAMP=array<vec3f,4>(vec3f(0.117647,0.250980,0.686275),vec3f(0.133333,0.827451,0.933333),vec3f(0.984314,0.749020,0.129412),vec3f(1.0));
const DENSITY_RAMP=array<vec3f,4>(vec3f(0.262745,0.219608,0.792157),vec3f(0.078431,0.721569,0.643137),vec3f(0.639216,0.901961,0.192157),vec3f(0.980392,0.792157,0.082353));
@group(0) @binding(0) var<uniform> c:ColorUniform;@group(0) @binding(2) var<storage,read> velPad:array<vec4f>;@group(0) @binding(5) var<storage,read> particleMeta:array<u32>;@group(0) @binding(10) var<storage,read> visuals:array<vec4f>;@group(0) @binding(16) var<storage,read> localDensity:array<vec2f>;@group(0) @binding(17) var<storage,read_write> renderVisuals:array<vec4f>;@group(0) @binding(20) var<storage,read> colorStats:array<f32>;
fn ramp(t:f32,r:array<vec3f,4>)->vec3f{let q=clamp(t,0.0,1.0)*3.0;let i=min(2u,u32(q));var stops=r;return mix(stops[i],stops[i+1u],q-f32(i));}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid:vec3u){let id=gid.x;if(id>=c.header.y){return;}let bits=particleMeta[id];var rgb=c.groups[min(7u,bits&255u)].xyz;var scale=1.0;let lo=colorStats[0];let hi=colorStats[1];if(c.header.x==1u||c.header.x==2u){let value=select(length(velPad[id].xyz),localDensity[id].x,c.header.x==2u);let range=max(hi-lo,1e-30);let bin=select(64u,min(127u,u32(clamp((value-lo)/range,0.0,0.999999)*128.0)),hi>lo);let q=(colorStats[132u+bin]+0.5*colorStats[4u+bin])/max(1.0,f32(c.header.y));let lin=select(0.5,clamp((value-colorStats[2])/max(0.0001,colorStats[3]-colorStats[2]),0.0,1.0),colorStats[3]>colorStats[2]);let t=0.65*q+0.35*lin;rgb=select(ramp(t,SPEED_RAMP),ramp(t,DENSITY_RAMP),c.header.x==2u);scale=0.8+0.45*t;}else if(c.header.x==3u&&visuals[id].x>=0.0){rgb=visuals[id].xyz;scale=visuals[id].w;}if((bits&256u)!=0u){rgb=mix(rgb,vec3f(0.9,1.0,1.0),0.82);}renderVisuals[id]=vec4f(rgb,max(0.08,scale));}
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
struct Metrics { polarization: f32, avgNeighbors: f32, meanSpeed: f32, clusterIndex: f32, colorMin: f32, colorMax: f32, pad0: vec2f }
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
var<workgroup> scratch: array<vec4f, 256>;
@compute @workgroup_size(256)
fn main(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) wid: vec3u) {
  var local: array<vec4f, 12>; for (var j = 0u; j < 12u; j++) { local[j] = vec4f(0.0); }
  for (var i = wid.x * 256u + lane; i < u.count; i += 256u * 256u) { let g = 2u + min(7u, particleMeta[i] & 255u); let p = vec4f(posMass[i].xyz, 1.0); local[0] += p; local[1] += vec4f(velPad[i].xyz, 1.0); local[g] += p; let vel = velPad[i].xyz; let spd = length(vel); let unitVel = select(vec3f(0.0), vel / spd, spd > 1e-6); local[10] += vec4f(unitVel, spd); }
  for (var j = 0u; j < 12u; j++) { scratch[lane] = local[j]; workgroupBarrier(); for (var stride = 128u; stride > 0u; stride >>= 1u) { if (lane < stride) { scratch[lane] += scratch[lane + stride]; } workgroupBarrier(); } if (lane == 0u) { partialGlobals[wid.x * 12u + j] = scratch[0]; } workgroupBarrier(); }
}
`;

export const globalsStage2Shader = uniformHeader + `
@group(0) @binding(6) var<storage, read> cellSpan: array<vec2u>;
@group(0) @binding(11) var<storage, read_write> globals: array<vec4f>;
@group(0) @binding(15) var<storage, read> partialGlobals: array<vec4f>;
var<workgroup> scratch: array<vec4f, 256>;
@compute @workgroup_size(256)
fn main(@builtin(local_invocation_index) lane: u32) {
  let numWg = max(1u, (u.count + 255u) / 256u); var local: array<vec4f, 12>; for (var j = 0u; j < 12u; j++) { local[j] = vec4f(0.0); }
  for (var i = lane; i < numWg; i += 256u) { for (var j = 0u; j < 12u; j++) { local[j] += partialGlobals[i * 12u + j]; } }
  var reduced: array<vec4f, 12>;
  for (var j = 0u; j < 12u; j++) { scratch[lane] = local[j]; workgroupBarrier(); for (var stride = 128u; stride > 0u; stride >>= 1u) { if (lane < stride) { scratch[lane] += scratch[lane + stride]; } workgroupBarrier(); } if (lane == 0u) { reduced[j] = scratch[0]; } workgroupBarrier(); }
  var occ = vec4f(0.0); for (var cell = lane; cell < u.nx * u.ny * u.nz; cell += 256u) { let n = f32(cellSpan[cell].y - cellSpan[cell].x); occ += vec4f(n, n * n, 1.0, 0.0); }
  scratch[lane] = occ; workgroupBarrier(); for (var stride = 128u; stride > 0u; stride >>= 1u) { if (lane < stride) { scratch[lane] += scratch[lane + stride]; } workgroupBarrier(); }
  if (lane == 0u) { let total = max(1.0, reduced[0].w); globals[0] = vec4f(reduced[0].xyz / total, 0.0); globals[1] = vec4f(reduced[1].xyz / total, 0.0); for (var g = 0u; g < 8u; g++) { let s = reduced[2u + g]; globals[2u + g] = vec4f(s.xyz / max(1.0, s.w), 0.0); } let unit = reduced[10]; let mean = scratch[0].x / max(1.0, scratch[0].z); let variance = max(0.0, scratch[0].y / max(1.0, scratch[0].z) - mean * mean); globals[10] = vec4f(length(unit.xyz) / total, 0.0, unit.w / total, variance / max(mean, 0.0001)); }
}
`;
