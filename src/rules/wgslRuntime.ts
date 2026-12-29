// Host packing: 24 scalars followed by ten global vectors and eight parameter vectors
export const uniformHeader = `
struct SimUniforms {
  count: u32, dim: u32, boundary: u32, tick: u32,
  scopeMode: u32, groupsMask: u32, rangeStart: u32, rangeEnd: u32,
  dt: f32, time: f32, gridPitch: f32, halfW: f32,
  halfH: f32, halfD: f32, nx: u32, ny: u32,
  nz: u32, cellW: f32, cellH: f32, cellD: f32,
  seed: u32, displayOnly: u32, damping: f32, maxSpeed: f32,
  center: vec4<f32>, meanVel: vec4<f32>,
  groupCenters: array<vec4<f32>, 8>,
  params: array<vec4<f32>, 8>,
}
@group(0) @binding(0) var<uniform> u: SimUniforms;

fn planar(v: vec3f) -> vec3f {
  return vec3f(v.xy, select(0.0, v.z, u.dim == 3u));
}
fn finiteValue(v: f32) -> bool {
  return (bitcast<u32>(v) & 0x7f800000u) != 0x7f800000u;
}
fn gridSize() -> vec3i { return vec3i(i32(u.nx), i32(u.ny), i32(u.nz)); }
fn gridCell(p: vec3f) -> vec3i {
  let size = gridSize();
  let h = vec3f(u.halfW, u.halfH, select(1.0, u.halfD, u.dim == 3u));
  let cell = vec3i(floor((planar(p) + h) / (2.0 * h) * vec3f(size)));
  if (u.boundary == 0u) { return ((cell % size) + size) % size; }
  return clamp(cell, vec3i(0), size - vec3i(1));
}
fn gridIndex(cell: vec3i) -> u32 {
  return u32(cell.x) + u.nx * (u32(cell.y) + u.ny * u32(cell.z));
}
`;

export const ruleRuntime = uniformHeader + `
@group(0) @binding(1) var<storage, read> posMass: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> velPad: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> memRead: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> memWrite: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> particleMeta: array<u32>;
@group(0) @binding(6) var<storage, read> cellSpan: array<vec2u>;
@group(0) @binding(7) var<storage, read> sortedPosId: array<vec4f>;
@group(0) @binding(8) var<storage, read_write> accumAcc: array<vec4<f32>>;
@group(0) @binding(9) var<storage, read_write> accumDv: array<vec4<f32>>;
@group(0) @binding(10) var<storage, read_write> visuals: array<vec4<f32>>;

var<private> id: u32;
var<private> pos: vec3f;
var<private> vel: vec3f;
// Leading double underscores are reserved by WGSL
var<private> dsl__ops: u32;
fn budget() -> bool {
  // A negative scale invalidates the entire frame, including later display passes
  if (dsl__ops >= 50000u) {
    visuals[id].w = -1.0;
    return false;
  }
  dsl__ops++;
  return true;
}
fn dsl_div(a: f32, b: f32) -> f32 {
  if (b == 0.0 || !finiteValue(b)) { return 0.0; }
  return a / b;
}
fn dsl_vdiv(a: vec3f, b: f32) -> vec3f {
  if (b == 0.0 || !finiteValue(b)) { return vec3f(0); }
  return a / b;
}
fn dsl_mod(a: f32, b: f32) -> f32 {
  if (b == 0.0) { return 0.0; }
  return a % b;
}
fn dsl_norm(v: vec3f) -> vec3f { return dsl_vdiv(v, length(v)); }
fn dsl_limit(v: vec3f, cap: f32) -> vec3f {
  let len = length(v);
  if (len > max(0.0, cap)) { return v * (max(0.0, cap) / len); }
  return v;
}
fn dsl_sqrt(v: f32) -> f32 { return sqrt(max(v, 0.0)); }
fn dsl_pow(v: f32, n: f32) -> f32 {
  if (n == 0.0) { return 1.0; }
  if (v == 0.0 || (v < 0.0 && trunc(n) != n)) { return 0.0; }
  return pow(abs(v), n) * select(1.0, -1.0, v < 0.0 && abs(n % 2.0) == 1.0);
}
fn dsl_smoothstep(a: f32, b: f32, v: f32) -> f32 {
  let t = clamp(dsl_div(v - a, b - a), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
fn dsl_rand(state: ptr<function, u32>) -> f32 {
  *state += 0x6d2b79f5u;
  let s = *state;
  var v = (s ^ (s >> 15u)) * (1u | s);
  v ^= v + (v ^ (v >> 7u)) * (61u | v);
  return min(0.99999994, f32(v ^ (v >> 14u)) / 4294967296.0);
}
fn dsl_group_center(g: f32) -> vec3f {
  if (g < 0.0 || g > 7.0 || g != trunc(g)) { return u.center.xyz; }
  return u.groupCenters[u32(g)].xyz;
}
fn dsl_get_mem(p: u32, slot: f32) -> f32 {
  return memRead[p][u32(i32(slot)) & 3u];
}
fn dsl_set_mem(slot: f32, v: f32) {
  if (u.displayOnly == 0u && finiteValue(v)) { memWrite[id][u32(i32(slot)) & 3u] = v; }
}
fn accumulate(a: vec4f, v: vec3f) -> vec4f {
  let b = a.xyz + planar(v);
  return vec4f(select(a.xyz, b, vec3<bool>(finiteValue(b.x), finiteValue(b.y), finiteValue(b.z))), 0.0);
}
fn dsl_add_accel(v: vec3f) {
  if (u.displayOnly == 0u) { accumAcc[id] = accumulate(accumAcc[id], v); }
}
fn dsl_add_force(v: vec3f) {
  let mass = posMass[id].w;
  if (mass > 0.0) { dsl_add_accel(v / mass); }
}
fn dsl_add_vel(v: vec3f) {
  if (u.displayOnly == 0u) { accumDv[id] = accumulate(accumDv[id], v); }
}
fn dsl_steer_toward(v: vec3f, gain: f32, cap: f32) {
  if (cap >= 0.0) { dsl_add_accel(dsl_limit(planar(v - pos) * gain, cap)); }
}
fn dsl_steer_vel(v: vec3f, gain: f32, cap: f32) {
  if (cap >= 0.0) { dsl_add_accel(dsl_limit(planar(v - vel) * gain, cap)); }
}
fn dsl_repel_from(v: vec3f, strength: f32, minDist: f32) {
  let d = planar(pos - v);
  let len = length(d);
  if (len > 0.0) { dsl_add_accel(d * (strength / max(len * len, minDist * minDist) / len)); }
}
fn dsl_damp(rate: f32) { dsl_add_accel(-vel * rate); }
fn dsl_set_scale(v: f32) {
  if (visuals[id].w >= 0.0 && finiteValue(v)) { visuals[id].w = clamp(v, 0.08, 3.0); }
}
fn dsl_hsl_to_rgb(v: vec3f) -> vec3f {
  let h = ((v.x % 360.0) + 360.0) % 360.0 / 60.0;
  let l = clamp(v.z, 0.0, 1.0);
  let c = (1.0 - abs(2.0 * l - 1.0)) * clamp(v.y, 0.0, 1.0);
  let k = (vec3f(h) + vec3f(0.0, 4.0, 2.0)) % vec3f(6.0);
  return vec3f(l - c * 0.5) + c * clamp(abs(k - vec3f(3.0)) - vec3f(1.0), vec3f(0), vec3f(1));
}
fn write_color(v: vec3f) {
  if (finiteValue(v.x) && finiteValue(v.y) && finiteValue(v.z)) {
    visuals[id] = vec4f(clamp(v, vec3f(0), vec3f(1)), visuals[id].w);
  }
}
fn dsl_set_color(v: vec3f) { write_color(v / select(1.0, 255.0, max(max(v.x, v.y), v.z) > 1.5)); }
fn dsl_set_rgb(v: vec3f) { write_color(v / 255.0); }
fn dsl_set_hsl(v: vec3f) { write_color(dsl_hsl_to_rgb(v)); }
fn apply_color(v: vec4f) {
  if (v.w == 1.0) { dsl_set_rgb(v.xyz); }
  else if (v.w == 2.0) { dsl_set_hsl(v.xyz); }
  else { dsl_set_color(v.xyz); }
}

struct WithinQuery { radius: f32, cap: u32, mask: u32, count: u32, }
struct WithinStats { count: u32, meanPos: vec3f, meanVel: vec3f, sep: vec3f, }
fn dsl_min_image(d0: vec3f) -> vec3f {
  let h = vec3f(u.halfW, u.halfH, u.halfD); var d = planar(d0);
  if (u.boundary == 0u) { d = select(select(d, d + 2.0 * h, d < -h), d - 2.0 * h, d > h); }
  return d;
}
fn within(nb: ptr<function, WithinQuery>, radius: f32, cap: f32, mask: f32) {
  (*nb).radius = radius; (*nb).cap = u32(clamp(cap, 0.0, 64.0)); (*nb).mask = u32(i32(mask)); (*nb).count = 0u;
  if ((*nb).cap == 0u || radius < 0.0 || ((*nb).mask & 255u) == 0u) { return; }
  let radiusSq = radius * radius; let center = gridCell(pos); let size = gridSize();
  let rx = i32(ceil(radius / max(u.cellW, 1e-6))); let ry = i32(ceil(radius / max(u.cellH, 1e-6))); let rz = select(0, i32(ceil(radius / max(u.cellD, 1e-6))), u.dim == 3u);
  var wx = min(size.x, 2 * rx + 1); var sx = select(center.x - rx, 0, wx == size.x);
  var wy = min(size.y, 2 * ry + 1); var sy = select(center.y - ry, 0, wy == size.y);
  var wz = select(1, min(size.z, 2 * rz + 1), u.dim == 3u); var sz = select(0, select(center.z - rz, 0, wz == size.z), u.dim == 3u);
  if (u.boundary != 0u) { let lo = max(vec3i(0), center - vec3i(rx, ry, rz)); let hi = min(size - vec3i(1), center + vec3i(rx, ry, rz)); sx = lo.x; sy = lo.y; sz = lo.z; wx = hi.x - lo.x + 1; wy = hi.y - lo.y + 1; wz = hi.z - lo.z + 1; }
  for (var oz = 0; oz < wz; oz++) { for (var oy = 0; oy < wy; oy++) { for (var ox = 0; ox < wx; ox++) {
    var cell = vec3i(sx + ox, sy + oy, sz + oz); if (u.boundary == 0u) { cell = ((cell % size) + size) % size; }
    let span = cellSpan[gridIndex(cell)]; for (var slot = span.x; slot < span.y; slot++) {
      if (!budget()) { return; }
      let packed = sortedPosId[slot]; let p_id = bitcast<u32>(packed.w); if (p_id == id || ((1u << (particleMeta[p_id] & 255u)) & (*nb).mask) == 0u) { continue; }
      let d = dsl_min_image(packed.xyz - pos); if (dot(d,d) <= radiusSq) { (*nb).count++; if ((*nb).count >= (*nb).cap) { return; } }
    }
  } } }
}
fn dsl_within_id(nb: ptr<function, WithinQuery>, index: u32) -> u32 {
  var matched = 0u; let radiusSq = (*nb).radius * (*nb).radius; let center = gridCell(pos); let size = gridSize();
  let rx = i32(ceil((*nb).radius / max(u.cellW, 1e-6))); let ry = i32(ceil((*nb).radius / max(u.cellH, 1e-6))); let rz = select(0, i32(ceil((*nb).radius / max(u.cellD, 1e-6))), u.dim == 3u);
  var wx = min(size.x, 2 * rx + 1); var sx = select(center.x - rx, 0, wx == size.x);
  var wy = min(size.y, 2 * ry + 1); var sy = select(center.y - ry, 0, wy == size.y);
  var wz = select(1, min(size.z, 2 * rz + 1), u.dim == 3u); var sz = select(0, select(center.z - rz, 0, wz == size.z), u.dim == 3u);
  if (u.boundary != 0u) { let lo = max(vec3i(0), center - vec3i(rx, ry, rz)); let hi = min(size - vec3i(1), center + vec3i(rx, ry, rz)); sx = lo.x; sy = lo.y; sz = lo.z; wx = hi.x - lo.x + 1; wy = hi.y - lo.y + 1; wz = hi.z - lo.z + 1; }
  for (var oz = 0; oz < wz; oz++) { for (var oy = 0; oy < wy; oy++) { for (var ox = 0; ox < wx; ox++) {
    var cell = vec3i(sx + ox, sy + oy, sz + oz); if (u.boundary == 0u) { cell = ((cell % size) + size) % size; }
    let span = cellSpan[gridIndex(cell)]; for (var slot = span.x; slot < span.y; slot++) {
      if (!budget()) { return id; }
      let packed = sortedPosId[slot]; let p_id = bitcast<u32>(packed.w); if (p_id == id || ((1u << (particleMeta[p_id] & 255u)) & (*nb).mask) == 0u) { continue; }
      let d = dsl_min_image(packed.xyz - pos); if (dot(d,d) <= radiusSq) { if (matched == index) { return p_id; } matched++; if (matched >= (*nb).cap) { return id; } }
    }
  } } }
  return id;
}
fn dsl_stream_within(nb: ptr<function, WithinQuery>, mode: u32, comfort: f32) -> vec3f {
  var sum = vec3f(0); var matched = 0u; var exhausted = false; let radiusSq = (*nb).radius * (*nb).radius; let center = gridCell(pos); let size = gridSize();
  let rx = i32(ceil((*nb).radius / max(u.cellW, 1e-6))); let ry = i32(ceil((*nb).radius / max(u.cellH, 1e-6))); let rz = select(0, i32(ceil((*nb).radius / max(u.cellD, 1e-6))), u.dim == 3u);
  var wx = min(size.x, 2 * rx + 1); var sx = select(center.x - rx, 0, wx == size.x);
  var wy = min(size.y, 2 * ry + 1); var sy = select(center.y - ry, 0, wy == size.y);
  var wz = select(1, min(size.z, 2 * rz + 1), u.dim == 3u); var sz = select(0, select(center.z - rz, 0, wz == size.z), u.dim == 3u);
  if (u.boundary != 0u) { let lo = max(vec3i(0), center - vec3i(rx, ry, rz)); let hi = min(size - vec3i(1), center + vec3i(rx, ry, rz)); sx = lo.x; sy = lo.y; sz = lo.z; wx = hi.x - lo.x + 1; wy = hi.y - lo.y + 1; wz = hi.z - lo.z + 1; }
  for (var oz = 0; oz < wz && matched < (*nb).cap && !exhausted; oz++) { for (var oy = 0; oy < wy && matched < (*nb).cap && !exhausted; oy++) { for (var ox = 0; ox < wx && matched < (*nb).cap && !exhausted; ox++) {
    var cell = vec3i(sx + ox, sy + oy, sz + oz); if (u.boundary == 0u) { cell = ((cell % size) + size) % size; }
    let span = cellSpan[gridIndex(cell)]; for (var slot = span.x; slot < span.y; slot++) {
      if (!budget()) { exhausted = true; break; }
      let packed = sortedPosId[slot]; let p_id = bitcast<u32>(packed.w); if (p_id == id || ((1u << (particleMeta[p_id] & 255u)) & (*nb).mask) == 0u) { continue; }
      let d = dsl_min_image(packed.xyz - pos); let ds = dot(d,d); if (ds > radiusSq) { continue; } matched++;
      if (mode == 0u) { sum += d; } else if (mode == 1u) { sum += planar(velPad[p_id].xyz); } else if (comfort >= 0.0 && ds <= comfort * comfort) { sum -= d / max(ds, 0.001); }
    }
  } } }
  let n = f32(max(1u, matched)); if (mode == 0u) { return pos + sum / n; } if (mode == 1u) { return sum / n; } return sum;
}
// NEAREST_BLOCK_START
struct NearestSet { count: u32, ids: array<u32, 32>, distSq: array<f32, 32>, }
fn nearest(nb: ptr<function, NearestSet>, k: f32, radius: f32, mask: f32) {
  (*nb).count = 0u; let cap = u32(clamp(k, 0.0, 32.0)); let radiusSq = radius * radius; let m = u32(i32(mask)); let center = gridCell(pos); let size = gridSize();
  let rx = i32(ceil(radius / max(u.cellW, 1e-6))); let ry = i32(ceil(radius / max(u.cellH, 1e-6))); let rz = select(0, i32(ceil(radius / max(u.cellD, 1e-6))), u.dim == 3u);
  var wx = min(size.x, 2 * rx + 1); var sx = select(center.x - rx, 0, wx == size.x);
  var wy = min(size.y, 2 * ry + 1); var sy = select(center.y - ry, 0, wy == size.y);
  var wz = select(1, min(size.z, 2 * rz + 1), u.dim == 3u); var sz = select(0, select(center.z - rz, 0, wz == size.z), u.dim == 3u);
  if (u.boundary != 0u) { let lo = max(vec3i(0), center - vec3i(rx, ry, rz)); let hi = min(size - vec3i(1), center + vec3i(rx, ry, rz)); sx = lo.x; sy = lo.y; sz = lo.z; wx = hi.x - lo.x + 1; wy = hi.y - lo.y + 1; wz = hi.z - lo.z + 1; }
  for (var oz = 0; oz < wz; oz++) { for (var oy = 0; oy < wy; oy++) { for (var ox = 0; ox < wx; ox++) {
    var cell = vec3i(sx + ox, sy + oy, sz + oz); if (u.boundary == 0u) { cell = ((cell % size) + size) % size; }
    let span = cellSpan[gridIndex(cell)]; for (var slot = span.x; slot < span.y; slot++) {
      if (!budget()) { return; }
      let packed = sortedPosId[slot]; let p_id = bitcast<u32>(packed.w); if (p_id == id || ((1u << (particleMeta[p_id] & 255u)) & m) == 0u) { continue; } let d = dsl_min_image(packed.xyz - pos); let ds = dot(d,d); if (ds > radiusSq) { continue; }
      var at = (*nb).count; while (at > 0u) { let prev = at - 1u; if ((*nb).distSq[prev] < ds || ((*nb).distSq[prev] == ds && (*nb).ids[prev] < p_id)) { break; } if (at < cap) { (*nb).ids[at] = (*nb).ids[prev]; (*nb).distSq[at] = (*nb).distSq[prev]; } at--; }
      if (at < cap) { (*nb).ids[at] = p_id; (*nb).distSq[at] = ds; (*nb).count = min(cap, (*nb).count + 1u); }
    }
  } } }
}
fn nearest_delta(nb: ptr<function, NearestSet>, i: u32) -> vec3f { return dsl_min_image(posMass[(*nb).ids[i]].xyz - pos); }
fn neighbor_delta(nb: ptr<function, NearestSet>, i: u32) -> vec3f { return nearest_delta(nb, i); }
fn aggregate_nearest(nb: ptr<function, NearestSet>, mode: u32, comfort: f32) -> vec3f {
  var sum = vec3f(0); for (var i = 0u; i < (*nb).count; i++) { let d = nearest_delta(nb, i); if (mode == 0u) { sum += d; } else if (mode == 1u) { sum += planar(velPad[(*nb).ids[i]].xyz); } else if (comfort >= 0.0 && (*nb).distSq[i] <= comfort * comfort) { sum -= d / max((*nb).distSq[i], 0.001); } }
  let n = f32(max(1u, (*nb).count)); if (mode == 0u) { return pos + sum / n; } if (mode == 1u) { return sum / n; } return sum;
}
// NEAREST_BLOCK_END
fn aggregate_neighbors(nb: ptr<function, WithinQuery>, mode: u32, comfort: f32) -> vec3f { return dsl_stream_within(nb, mode, comfort); }
fn dsl_stream_sep(nb: ptr<function, WithinQuery>, comfort: f32) -> vec3f { return dsl_stream_within(nb, 2u, comfort); }

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  id = gid.x;
  if (id >= u.count) { return; }
  // Keep the same automatic layout even for rules with no queries or outputs
  _ = arrayLength(&cellSpan);
  _ = arrayLength(&sortedPosId);
  _ = arrayLength(&accumAcc);
  _ = arrayLength(&accumDv);
  _ = arrayLength(&visuals);
  if (u.displayOnly == 0u) { memWrite[id] = memRead[id]; }
  let bits = particleMeta[id];
  let groupId = bits & 255u;
  let selected = (bits & 256u) != 0u;
  if (u.scopeMode == 1u && (u.groupsMask & (1u << groupId)) == 0u) { return; }
  if (u.scopeMode == 2u && !selected) { return; }
  if (u.scopeMode == 3u && (id < u.rangeStart || id > u.rangeEnd)) { return; }
  pos = planar(posMass[id].xyz);
  vel = planar(velPad[id].xyz);
  var rng_state = u.seed ^ ((u.tick + 1u) * 0x9e3779b9u) ^ ((id + 1u) * 0x85ebca6bu);
`;
