import { DEFAULT_BACKEND_OPTIONS, type ComputeBackend, type RuleSpec, type WorldConfig } from './engine/types';
import { DEFAULT_WORLD_CONFIG } from './engine/world';
import { PRESETS } from './presets/presets';
import { parseRuleGroupFile, record, validConfig, validRules, type RuleGroupFile } from './presets/ruleGroupFile';

export const WORKSPACE_KEY = 'emergencing.workspace.v3';
export interface Workspace { presetId: string; config: WorldConfig; rules: RuleSpec[]; customPresets: RuleGroupFile[] }
export function supportsWebGpu(): boolean {
  return typeof navigator !== 'undefined' && 'gpu' in navigator && Boolean(navigator.gpu);
}
export function preferredDefaultBackend(): ComputeBackend {
  return supportsWebGpu() ? 'webgpu' : DEFAULT_BACKEND_OPTIONS.computeBackend;
}
export function defaultWorkspace(): Workspace {
  const preset = PRESETS[0];
  const computeBackend = preset.config.computeBackend && preset.config.computeBackend !== 'auto'
    ? preset.config.computeBackend
    : preferredDefaultBackend();
  return { presetId: preset.id, config: { ...DEFAULT_WORLD_CONFIG, ...preset.config, computeBackend,
    bounds: { ...DEFAULT_WORLD_CONFIG.bounds, ...preset.config.bounds }, groups: (preset.config.groups ?? DEFAULT_WORLD_CONFIG.groups).map(g => ({ ...g })) },
  customPresets: [], rules: preset.rules.map(rule => ({ ...rule, scope: { ...rule.scope }, paramValues: { ...rule.paramValues } })) };
}
export function newRuleId(): string {
  const id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `custom-${id}`;
}

export function sanitizeRuleName(value: string): string {
  return value.replace(/[\x00-\x1F\x7F\u00B7\u2022\u2219\u30FB\u2027\u3002]/gu, '')
    .slice(0, 100).replace(/\.[.\s]*$/u, '');
}

export function parseWorkspace(raw: string | null): Workspace | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!record(value) || !validConfig(value.config) || !validRules(value.rules, value.config.count)) return null;
    const customs = value.customPresets ?? [];
    if (!Array.isArray(customs)) return null;
    value.config = { ...DEFAULT_BACKEND_OPTIONS, ...value.config };
    const parsed = customs.map(preset => parseRuleGroupFile(JSON.stringify(preset)));
    const ids = new Set(PRESETS.map(preset => preset.id));
    for (const preset of parsed) { if (!preset || ids.has(preset.id)) return null; ids.add(preset.id); }
    if (typeof value.presetId !== 'string' || !ids.has(value.presetId)) return null;
    value.customPresets = parsed;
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
