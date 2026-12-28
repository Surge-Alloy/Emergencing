import type { RuleSpec, WorldConfig } from './engine/types';
import { DEFAULT_WORLD_CONFIG } from './engine/world';
import { PRESETS } from './presets/presets';

export const WORKSPACE_KEY = 'emergencing.workspace.v2';
export interface Workspace { presetId: string; config: WorldConfig; rules: RuleSpec[] }
export function defaultWorkspace(): Workspace {
  const preset = PRESETS[0];
  return { presetId: preset.id, config: { ...DEFAULT_WORLD_CONFIG, ...preset.config,
    bounds: { ...DEFAULT_WORLD_CONFIG.bounds, ...preset.config.bounds } },
  rules: preset.rules.map(rule => ({ ...rule, scope: { ...rule.scope }, paramValues: { ...rule.paramValues } })) };
}
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const integer = (value: unknown): value is number => finite(value) && Number.isInteger(value) && value >= 0;
const member = (value: unknown, options: string[]): value is string => typeof value === 'string' && options.includes(value);
const ascii = (value: unknown): value is string => typeof value === 'string' && /^[\x00-\x7F]*$/.test(value);
const cleanName = (value: unknown): value is string => typeof value === 'string' && value.length <= 100 && !/[\x00-\x1F\x7F\u00B7\u2022\u2219\u30FB\u2027\u3002]|\.\s*$/u.test(value);

export function sanitizeRuleName(value: string): string {
  return value.replace(/[\x00-\x1F\x7F\u00B7\u2022\u2219\u30FB\u2027\u3002]/gu, '')
    .slice(0, 100).replace(/\.[.\s]*$/u, '');
}

export function parseWorkspace(raw: string | null): Workspace | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!record(value) || !PRESETS.some(preset => preset.id === value.presetId) || !record(value.config) || !Array.isArray(value.rules)) return null;
    const c = value.config;
    if ((c.dim !== 2 && c.dim !== 3) || !integer(c.count) || c.count > 16384 || !finite(c.seed) || !record(c.bounds) ||
      !member(c.boundary, ['wrap', 'bounce']) || !member(c.colorMode, ['group', 'speed', 'density'])) return null;
    for (const key of ['dt', 'cellSize'] as const) if (!finite(c[key]) || c[key] <= 0) return null;
    for (const key of ['damping', 'maxSpeed', 'initialSpeed'] as const) if (!finite(c[key]) || c[key] < 0) return null;
    if (!finite(c.bounds.halfW) || c.bounds.halfW <= 0 || !finite(c.bounds.halfH) || c.bounds.halfH <= 0 ||
      !finite(c.bounds.halfD) || c.bounds.halfD < 0 || (c.dim === 3 && c.bounds.halfD === 0)) return null;
    const ids = new Set<string>();
    for (const rule of value.rules) {
      if (!record(rule) || !ascii(rule.id) || !rule.id || ids.has(rule.id) || !cleanName(rule.name) || !ascii(rule.code) ||
        typeof rule.enabled !== 'boolean' || !member(rule.language, ['js', 'dsl']) || !record(rule.scope) || !record(rule.paramValues)) return null;
      ids.add(rule.id);
      const scope = rule.scope;
      if (!member(scope.mode, ['all', 'groups', 'selected', 'range']) || !integer(scope.groupsMask) || scope.groupsMask > 15 ||
        !integer(scope.rangeStart) || !integer(scope.rangeEnd) || scope.rangeStart > scope.rangeEnd ||
        scope.rangeEnd > Math.max(0, c.count - 1)) return null;
      if (!Object.entries(rule.paramValues).every(([key, val]) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) && finite(val))) return null;
    }
    return value as unknown as Workspace;
  } catch { return null; }
}

export function readWorkspace(): Workspace {
  try { return parseWorkspace(localStorage.getItem(WORKSPACE_KEY)) ?? defaultWorkspace(); }
  catch { return defaultWorkspace(); }
}

export function randomSubset(count: number, random = Math.random): number[] {
  const ids = Array.from({ length: count }, (_, id) => id);
  const size = Math.round(count * 0.15);
  for (let i = 0; i < size; i++) {
    const j = i + Math.min(count - i - 1, Math.floor(Math.max(0, random()) * (count - i)));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  return ids.slice(0, size);
}
