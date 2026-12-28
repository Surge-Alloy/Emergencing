import type { FrameSnapshot, RuleParamSpec, RuleSpec, WorldConfig } from '../engine/types';

export type MainToWorkerMsg =
  | { type: 'init'; config: Partial<WorldConfig>; rules: RuleSpec[]; playing: boolean }
  | { type: 'setPlaying'; playing: boolean }
  | { type: 'stepOnce'; substeps?: number }
  | { type: 'reset' }
  | { type: 'setConfig'; config: Partial<WorldConfig> }
  | { type: 'setRules'; rules: RuleSpec[] }
  | { type: 'updateRuleParams'; ruleId: string; values: Record<string, number> }
  | { type: 'setSelection'; ids: number[]; additive: boolean }
  | { type: 'clearSelection' };

export type WorkerToMainMsg =
  | { type: 'snapshot'; snapshot: FrameSnapshot; paramSpecs: Record<string, RuleParamSpec[]>; config: WorldConfig }
  | { type: 'rulesMeta'; paramSpecs: Record<string, RuleParamSpec[]>; diagnostics: Record<string, string> }
  | { type: 'error'; message: string };
