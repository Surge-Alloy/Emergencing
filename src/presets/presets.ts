import { GROUP_PALETTE, type RuleSpec, type WorldConfig } from '../engine/types';

export interface PresetDefinition {
  id: string;
  name: string;
  summary: string;
  config: Partial<WorldConfig>;
  rules: RuleSpec[];
}
function rule(id: string, name: string, code: string, groupsMask = 255): RuleSpec {
  return { id, name, code: code.trim(), enabled: true, language: 'js', paramValues: {},
    scope: { mode: groupsMask === 255 ? 'all' : 'groups', groupsMask, rangeStart: 0, rangeEnd: 0 } };
}

const fourGroups = () => GROUP_PALETTE.slice(0, 4).map((color, i) => ({ name: `G${i} 族群`, color, ratio: 25 }));

const lifeMatrix = [
  [0.65, 0.95, -0.5, -0.75],
  [-0.35, 0.55, 1, -0.55],
  [-0.7, -0.3, 0.6, 0.95],
  [0.95, -0.65, -0.25, 0.5],
];
export const PRESETS: PresetDefinition[] = [
  {
    id: 'nearest8-cohesion', name: '八邻域均值趋向 + 软核排斥',
    summary: '收集最近 8 个粒子位置求平均并趋向 / 近距软核防重叠',
    config: { count: 1800, seed: 42, boundary: 'wrap', damping: 0.12, initialSpeed: 16, maxSpeed: 110, cellSize: 45 },
    rules: [rule('nearest8', '八邻域中心聚合 [全部]', `
const radius = param('radius', 100, 20, 200, 1);
const cohesion = param('cohesion', 1.2, 0, 5, 0.05);
const comfort = param('comfort', 16, 4, 40, 1);
const core = param('core', 180, 0, 600, 5);
const nb = ctx.nearest(8, radius);
if (nb.count > 0) {
  p.steerToward(nb.meanPos(), cohesion, 65);
  p.addAccelVec(nb.separationVec(comfort), core);
}
p.damp(0.12);
`)],
  },
  {
    id: 'gravity-fountain', name: '重力沉降 + G0 热羽流喷泉',
    summary: '全局向下重力与流体压力排斥 / 仅对 G0 子集施加中心热浮力',
    config: { count: 1800, seed: 71, boundary: 'bounce', damping: 0.12, initialSpeed: 22, maxSpeed: 175, cellSize: 32 },
    rules: [
      rule('gravity', '全局重力与流体压力 [全部]', `
p.addAccel(0, param('g', -120, -300, 30), 0);
const nb = ctx.within(param('pressure_radius', 25, 8, 60, 1), 48);
p.addAccelVec(nb.separationVec(), param('pressure', 260, 0, 900, 5));
p.damp(0.08);
`),
      rule('thermal-g0', '中心热浮力喷流 [分组 G0]', `
const width = param('plume_width', 105, 20, 220, 1);
const lift = param('buoyancy', 310, 0, 650, 5);
const radial = Math.hypot(p.x, ctx.dim === 3 ? p.z : 0);
if (radial < width) {
  const heat = 1 - radial / width;
  p.addAccel(-p.x * 0.25, lift * (0.4 + heat * 0.6), -p.z * 0.25);
} else if (p.y < -ctx.bounds.halfH * 0.65) {
  p.addAccel(-p.x * 0.7, 45, -p.z * 0.7);
}
`, 1),
    ],
  },
  {
    id: 'boids-flocking', name: 'Boids 经典鸟群涌现',
    summary: '邻域聚合 / 速度对齐 / 近距分离 / 2D 与 3D 通用群体迁徙',
    config: { count: 1800, seed: 108, boundary: 'wrap', damping: 0.015, initialSpeed: 48, maxSpeed: 140, cellSize: 50 },
    rules: [rule('boids', '聚合 + 对齐 + 分离 [全部]', `
const radius = param('radius', 90, 25, 180, 1);
const cohesion = param('cohesion', 0.7, 0, 3, 0.05);
const align = param('align', 2.8, 0, 8, 0.1);
const nb = ctx.nearest(16, radius);
if (nb.count > 0) {
  p.steerToward(nb.meanPos(), cohesion, 45);
  p.steerVelocity(nb.meanVel(), align, 85);
  p.addAccelVec(nb.separationVec(param('comfort', 19, 5, 40, 1)), param('separation', 220, 0, 700, 5));
}
if (p.speed > 0.001) p.steerVelocity(p.vel.norm().scale(param('cruise', 55, 10, 120, 1)), 0.6, 25);
`)],
  },
  {
    id: 'particle-life', name: '非对称粒子生命 Particle Life',
    summary: '四物种非对称吸引排斥矩阵 / 自发涌现追逐滑翔体与细胞环',
    config: { groups: fourGroups(), count: 2200, seed: 2026, boundary: 'wrap', damping: 1.8, initialSpeed: 8, maxSpeed: 125, cellSize: 50 },
    rules: lifeMatrix.map((row, group) => rule(`life-g${group}`, `物种非对称交互 [分组 G${group}]`, `
const radius = param('radius', 85, 30, 160, 1);
const core = param('core_fraction', 0.24, 0.1, 0.5, 0.01);
const strength = param('strength', 32, 0, 100, 1);
const nb = ctx.within(radius, 64);
for (let i = 0; i < nb.count; i++) {
  const d = nb.dist(i) / radius;
  if (d <= 0) continue;
  const g = nb.group(i);
  const affinity = g === 0 ? ${row[0]} : g === 1 ? ${row[1]} : g === 2 ? ${row[2]} : ${row[3]};
  const force = d < core ? 3 * (d / core - 1) : affinity * (1 - Math.abs(2 * (d - core) / (1 - core) - 1));
  p.addAccelVec(nb.dirTo(i), force * strength);
}
`, 1 << group)),
  },
  {
    id: 'predator-prey', name: '捕食者与猎物群体博弈',
    summary: 'G0 G1 G2 猎物八邻域结群逃逸 / G3 捕食者高速追踪围猎',
    config: { groups: fourGroups(), count: 1800, seed: 404, boundary: 'wrap', damping: 0.03, initialSpeed: 42, maxSpeed: 190, cellSize: 55 },
    rules: [
      rule('prey', '结群与逃逸 [分组 G0 G1 G2]', `
const flock = ctx.nearest(8, param('flock_radius', 95, 30, 180, 1), ctx.G0 | ctx.G1 | ctx.G2);
if (flock.count > 0) {
  p.steerToward(flock.meanPos(), 0.8, 45);
  p.steerVelocity(flock.meanVel(), 1.8, 65);
  p.addAccelVec(flock.separationVec(18), 180);
}
const danger = ctx.nearest(4, param('fear_radius', 100, 20, 200, 1), ctx.G3);
if (danger.count > 0) {
  p.addAccelVec(danger.separationVec(), param('fear', 1800, 0, 5000, 25));
  p.steerVelocity(p.pos.sub(danger.meanPos()).norm().scale(130), 2, 120);
} else if (p.speed > 0.001) p.steerVelocity(p.vel.norm().scale(65), 0.5, 30);
`, 7),
      rule('predators', '高速追猎 [分组 G3]', `
const prey = ctx.nearest(3, param('hunt_radius', 180, 50, 300, 1), ctx.G0 | ctx.G1 | ctx.G2);
if (prey.count > 0) {
  const direction = prey.meanPos().sub(p.pos).norm();
  p.steerVelocity(direction.scale(param('hunt_speed', 155, 60, 190, 1)), param('pursuit', 2.4, 0, 6, 0.1), 150);
  p.addVel(direction.x * ctx.dt * 8, direction.y * ctx.dt * 8, direction.z * ctx.dt * 8);
}
const peers = ctx.within(22, 16, ctx.G3);
p.addAccelVec(peers.separationVec(), 210);
`, 8),
    ],
  },
];
