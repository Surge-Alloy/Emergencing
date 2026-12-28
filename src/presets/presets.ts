import type { RuleSpec, WorldConfig } from '../engine/types';

export interface PresetDefinition {
  id: string;
  name: string;
  summary: string;
  config: Partial<WorldConfig>;
  rules: RuleSpec[];
}
function rule(id: string, name: string, code: string, groupsMask = 15): RuleSpec {
  return { id, name, code: code.trim(), enabled: true, language: 'js', paramValues: {},
    scope: { mode: groupsMask === 15 ? 'all' : 'groups', groupsMask, rangeStart: 0, rangeEnd: 0 } };
}

const lifeMatrix = [
  [0.65, 0.95, -0.5, -0.75],
  [-0.35, 0.55, 1, -0.55],
  [-0.7, -0.3, 0.6, 0.95],
  [0.95, -0.65, -0.25, 0.5],
];
export const PRESETS: PresetDefinition[] = [
  {
    id: 'nearest8-cohesion', name: 'Nearest-8 Cohesion + Soft Core',
    summary: 'Local centroid attraction / soft-core repulsion / nearest eight topology',
    config: { count: 1800, seed: 42, boundary: 'wrap', damping: 0.12, initialSpeed: 16, maxSpeed: 110, cellSize: 45 },
    rules: [rule('nearest8', 'Nearest-8 Cohesion [ALL]', `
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
    id: 'gravity-fountain', name: 'Gravity + G0 Thermal Plume',
    summary: 'Downward gravity / central G0 buoyancy / local fluid pressure / bounce walls',
    config: { count: 1800, seed: 71, boundary: 'bounce', damping: 0.12, initialSpeed: 22, maxSpeed: 175, cellSize: 32 },
    rules: [
      rule('gravity', 'Gravity + Pressure [ALL]', `
p.addAccel(0, param('g', -120, -300, 30), 0);
const nb = ctx.within(param('pressure_radius', 25, 8, 60, 1), 48);
p.addAccelVec(nb.separationVec(), param('pressure', 260, 0, 900, 5));
p.damp(0.08);
`),
      rule('thermal-g0', 'Thermal Plume [GROUPS: G0]', `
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
    id: 'boids-flocking', name: 'Boids Flocking 2D / 3D',
    summary: 'Cohesion / velocity alignment / soft separation / coherent moving flocks',
    config: { count: 1800, seed: 108, boundary: 'wrap', damping: 0.015, initialSpeed: 48, maxSpeed: 140, cellSize: 50 },
    rules: [rule('boids', 'Cohesion + Alignment + Separation [ALL]', `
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
    id: 'particle-life', name: 'Asymmetric Particle Life',
    summary: 'Four asymmetric species / chasing gliders / cellular rings / soft-core exclusion',
    config: { count: 2200, seed: 2026, boundary: 'wrap', damping: 1.8, initialSpeed: 8, maxSpeed: 125, cellSize: 50 },
    rules: lifeMatrix.map((row, group) => rule(`life-g${group}`, `Asymmetric Interactions [GROUPS: G${group}]`, `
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
    id: 'predator-prey', name: 'Predator Swarm Hunt',
    summary: 'G0 G1 G2 prey flock and flee / G3 predators pursue with higher cruise speed',
    config: { count: 1800, seed: 404, boundary: 'wrap', damping: 0.03, initialSpeed: 42, maxSpeed: 190, cellSize: 55 },
    rules: [
      rule('prey', 'Flock + Flee [GROUPS: G0 G1 G2]', `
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
      rule('predators', 'Pursuit + Speed Boost [GROUPS: G3]', `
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
