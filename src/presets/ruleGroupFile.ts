import { validateRuleSource } from '../rules/sourceValidation';
import { DEFAULT_BACKEND_OPTIONS, MAX_PARTICLES, type RuleSpec, type WorldConfig } from '../engine/types';
import { validGroups } from '../engine/groups';

export interface RuleGroupFile {
  schemaVersion: 1;
  id: string;
  name: string;
  summary: string;
  config: Partial<WorldConfig>;
  rules: RuleSpec[];
}
export const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const integer = (value: unknown): value is number => finite(value) && Number.isInteger(value) && value >= 0;
const member = <T extends string>(value: unknown, options: T[]): value is T => typeof value === 'string' && options.some(option => option === value);
const ascii = (value: unknown): value is string => typeof value === 'string' && /^[\x00-\x7F]+$/.test(value);
export const cleanName = (value: unknown, limit = 100): value is string => typeof value === 'string' && value.length <= limit &&
  !/[\x00-\x1F\x7F\u00B7\u2022\u2219\u30FB\u2027\u3002]|\.\s*$/u.test(value);
const safeId = (value: unknown): value is string => ascii(value) && value.length <= 160 && !/[\x00-\x20\x7F]/.test(value);

export function validConfig(value: unknown, partial = false): value is WorldConfig {
  if (!record(value)) return false;
  const checks: Record<keyof WorldConfig, (v: unknown) => boolean> = {
    computeBackend: v => v === undefined || member(v, ['auto', 'webgpu', 'cpu']),
    renderStyle: v => v === undefined || member(v, ['glow', 'solid']),
    dim: v => v === 2 || v === 3,
    count: v => integer(v) && v <= MAX_PARTICLES,
    seed: finite,
    bounds: v => record(v) && Object.keys(v).every(k => ['halfW', 'halfH', 'halfD'].includes(k)) &&
      finite(v.halfW) && v.halfW > 0 && finite(v.halfH) && v.halfH > 0 && finite(v.halfD) && v.halfD >= 0 && (value.dim !== 3 || v.halfD > 0),
    boundary: v => member(v, ['wrap', 'bounce']),
    colorMode: v => member(v, ['group', 'speed', 'density', 'rule']),
    dt: v => finite(v) && v > 0,
    cellSize: v => finite(v) && v > 0,
    damping: v => finite(v) && v >= 0,
    maxSpeed: v => finite(v) && v >= 0,
    initialSpeed: v => finite(v) && v >= 0,
    groups: validGroups,
    spawnLayout: v => member(v, ['random', 'grid', 'dam']),
    ticksPerSecond: v => finite(v) && v >= 1 && v <= 120,
  };
  return Object.keys(value).every(k => Object.hasOwn(checks, k)) &&
    Object.entries(checks).every(([key, check]) => partial && !Object.hasOwn(value, key) || check(value[key]));
}
export function validRules(value: unknown, count = MAX_PARTICLES): value is RuleSpec[] {
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  for (const rule of value) {
    if (!record(rule) || !safeId(rule.id) || ids.has(rule.id) || !cleanName(rule.name) ||
      typeof rule.enabled !== 'boolean' || !member(rule.language, ['js', 'dsl']) ||
      typeof rule.code !== 'string' || !rule.code.length || !validateRuleSource(rule.code, rule.language).ok ||
      rule.kind !== undefined && !member(rule.kind, ['motion', 'color']) || !record(rule.scope) || !record(rule.paramValues)) return false;
    ids.add(rule.id);
    const scope = rule.scope;
    if (!member(scope.mode, ['all', 'groups', 'selected', 'range']) || !integer(scope.groupsMask) || scope.groupsMask > 255 ||
      !integer(scope.rangeStart) || !integer(scope.rangeEnd) || scope.rangeStart > scope.rangeEnd || scope.rangeEnd > Math.max(0, count - 1)) return false;
    if (!Object.entries(rule.paramValues).every(([key, val]) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) && finite(val))) return false;
  }
  return true;
}
export function parseRuleGroupFile(raw: string): RuleGroupFile | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!record(value) || value.schemaVersion !== 1 || !safeId(value.id) || !cleanName(value.name) ||
      !value.name.trim() || !cleanName(value.summary, 500) || !validConfig(value.config, true) ||
      !validRules(value.rules, value.config.count)) return null;
    value.config = { ...DEFAULT_BACKEND_OPTIONS, ...value.config };
    return value as unknown as RuleGroupFile;
  } catch { return null; }
}
export function serializeRuleGroupFile(meta: { id?: string; name: string; summary?: string }, config: WorldConfig, rules: RuleSpec[]): string {
  const file: RuleGroupFile = { schemaVersion: 1, id: meta.id ?? `custom-${Date.now().toString(36)}`,
    name: meta.name, summary: meta.summary ?? '', config, rules };
  const raw = JSON.stringify(file, null, 2);
  if (!parseRuleGroupFile(raw)) throw new Error('规则群包含无效配置或非 ASCII 代码');
  return raw;
}
