import { uniformHeader } from '../rules/wgslRuntime';

export const clearGridShader = uniformHeader + `
@group(0) @binding(6) var<storage, read_write> cellHead: array<i32>;
@group(0) @binding(8) var<storage, read_write> accumAcc: array<vec4f>;
@group(0) @binding(9) var<storage, read_write> accumDv: array<vec4f>;
@group(0) @binding(10) var<storage, read_write> visuals: array<vec4f>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id < u.nx * u.ny * u.nz) { cellHead[id] = -1; }
  if (id < u.count && u.displayOnly == 0u) {
    accumAcc[id] = vec4f(0);
    accumDv[id] = vec4f(0);
    visuals[id] = vec4f(-1.0, 0.0, 0.0, 1.0);
  }
}
`;

export const buildGridShader = uniformHeader + `
@group(0) @binding(1) var<storage, read> posMass: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> cellHead: array<atomic<i32>>;
@group(0) @binding(7) var<storage, read_write> particleNext: array<i32>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id >= u.count) { return; }
  let cell = gridIndex(gridCell(posMass[id].xyz));
  particleNext[id] = atomicExchange(&cellHead[cell], i32(id));
}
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

// Reduce the integrated state before color rules without an extra host round trip
export const globalsShader = uniformHeader + `
@group(0) @binding(1) var<storage, read> posMass: array<vec4f>;
@group(0) @binding(2) var<storage, read> velPad: array<vec4f>;
@group(0) @binding(5) var<storage, read> particleMeta: array<u32>;
@group(0) @binding(11) var<storage, read_write> globals: array<vec4f>;
var<workgroup> sums: array<array<vec4f, 10>, 64>;

@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) lane: u32) {
  for (var i = lane; i < u.count; i += 64u) {
    let g = 2u + (particleMeta[i] & 255u);
    let p = vec4f(posMass[i].xyz, 1.0);
    sums[lane][0] += p;
    sums[lane][1] += vec4f(velPad[i].xyz, 1.0);
    sums[lane][g] += p;
  }
  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    workgroupBarrier();
    if (lane < stride) {
      for (var j = 0u; j < 10u; j++) { sums[lane][j] += sums[lane + stride][j]; }
    }
  }
  workgroupBarrier();
  if (lane < 10u) {
    let v = select(sums[0][lane], sums[0][0], sums[0][lane].w == 0.0);
    globals[lane] = vec4f(v.xyz / max(1.0, v.w), 0.0);
  }
}
`;

// Atomic insertion order is device-dependent. Stable four-bit radix passes
// restore the CPU grid's descending ID order before capped within queries.
// Each invocation exclusively owns one cell and all links reachable from it.
export const orderGridShader = uniformHeader + `
@group(0) @binding(6) var<storage, read_write> cellHead: array<i32>;
@group(0) @binding(7) var<storage, read_write> particleNext: array<i32>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let cell = gid.x;
  if (cell >= u.nx * u.ny * u.nz) { return; }
  var head = cellHead[cell];
  if (head < 0 || particleNext[head] < 0) { return; }
  for (var shift = 0u; shift < 16u && (u.count >> shift) != 0u; shift += 4u) {
    var first: array<i32, 16>;
    var last: array<i32, 16>;
    for (var b = 0u; b < 16u; b++) { first[b] = -1; }
    for (var i = 0u; head >= 0 && i < u.count; i++) {
      let nextId = particleNext[head];
      let bucket = (u32(head) >> shift) & 15u;
      if (first[bucket] < 0) { first[bucket] = head; }
      else { particleNext[last[bucket]] = head; }
      last[bucket] = head;
      head = nextId;
    }
    head = -1;
    for (var b = 0u; b < 16u; b++) {
      if (first[b] >= 0) {
        particleNext[last[b]] = head;
        head = first[b];
      }
    }
  }
  cellHead[cell] = head;
}
`;
