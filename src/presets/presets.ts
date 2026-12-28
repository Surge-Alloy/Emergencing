import boids from './groups/boids-flocking.emergencing.json';
import fluid from './groups/ascii-fluid.emergencing.json';
import life from './groups/game-of-life.emergencing.json';
import nearest from './groups/nearest8-cohesion.emergencing.json';
import particleLife from './groups/particle-life.emergencing.json';
import predatorPrey from './groups/predator-prey.emergencing.json';
import dslBoids from './groups/dsl-boids.emergencing.json';
import dslGalaxy from './groups/dsl-vortex-galaxy.emergencing.json';
import dslFireflies from './groups/dsl-kuramoto-fireflies.emergencing.json';
import dslSupernova from './groups/dsl-supernova-shockwave.emergencing.json';
import dslLorenz from './groups/dsl-lorenz-attractor.emergencing.json';
import dslThomas from './groups/dsl-thomas-labyrinth.emergencing.json';
import dslChladni from './groups/dsl-chladni-cymatics.emergencing.json';
import dslHopf from './groups/dsl-hopf-fibration.emergencing.json';
import { parseRuleGroupFile, type RuleGroupFile } from './ruleGroupFile';

export type PresetDefinition = Omit<RuleGroupFile, 'schemaVersion'>;

// Built-ins cross the same validation boundary as imported user files
function loadBuiltIn(value: unknown): RuleGroupFile {
  const preset = parseRuleGroupFile(JSON.stringify(value));
  if (!preset) throw new Error('内置规则群格式无效');
  return preset;
}

export const PRESETS: PresetDefinition[] = [
  boids, fluid, life, nearest, particleLife, predatorPrey,
  dslBoids, dslGalaxy, dslFireflies, dslSupernova, dslLorenz, dslThomas, dslChladni, dslHopf,
].map(loadBuiltIn);
