export const MAX_PARTICLES = 65536;
export type ComputeBackend = 'auto' | 'webgpu' | 'cpu';
export type ActiveBackend = 'webgpu' | 'cpu';
export type RenderStyle = 'glow' | 'solid';
export const DEFAULT_BACKEND_OPTIONS = { computeBackend: 'auto', renderStyle: 'glow' } as const;

export type Dimension = 2 | 3;
export type BoundaryMode = 'wrap' | 'bounce';
export type ColorMode = 'group' | 'speed' | 'density' | 'rule';

export type SpawnLayout = 'random' | 'grid' | 'dam';
export type RuleKind = 'motion' | 'color';
export interface GroupSpec { name: string; color: string; ratio: number }
export const MAX_GROUPS = 8;
export const GROUP_PALETTE = ['#38bdf8', '#f59e0b', '#10b981', '#fb7185', '#a78bfa', '#f472b6', '#34d399', '#facc15'] as const;
export const DEFAULT_GROUPS: GroupSpec[] = [{ name: 'G0 主群', color: '#38bdf8', ratio: 100 }];

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface WorldBounds {
  halfW: number;
  halfH: number;
  halfD: number;
}

// The plan leaves WorldConfig fields implicit; keep simulation settings together.
export interface WorldConfig {
  computeBackend?: ComputeBackend;
  renderStyle?: RenderStyle;
  dim: Dimension;
  count: number;
  seed: number;
  bounds: WorldBounds;
  boundary: BoundaryMode;
  dt: number;
  damping: number;
  maxSpeed: number;
  initialSpeed: number;
  cellSize: number;
  colorMode: ColorMode;
  groups: GroupSpec[];
  spawnLayout: SpawnLayout;
  ticksPerSecond: number;
}

export type RuleLanguage = 'js' | 'dsl';

export interface RuleScope {
  mode: 'all' | 'groups' | 'selected' | 'range';
  groupsMask: number;
  rangeStart: number;
  rangeEnd: number;
}

export interface RuleParamSpec {
  comment?: string;
  key: string;
  defaultValue: number;
  min: number;
  max: number;
  step: number;
}

export interface RuleSpec {
  kind?: RuleKind;
  id: string;
  name: string;
  enabled: boolean;
  language: RuleLanguage;
  scope: RuleScope;
  code: string;
  paramValues: Record<string, number>;
}

export interface EmergenceMetrics {
  polarization: number;
  avgNeighbors: number;
  meanSpeed: number;
  clusterIndex: number;
}

export interface FrameSnapshot {
  activeBackend?: ActiveBackend;
  backendNote?: string;
  gpuAdapter?: string;
  gpuIntegrated?: boolean;
  tick: number;
  dim: Dimension;
  count: number;
  bounds: WorldBounds;
  selectedCount: number;
  positions: Float32Array;
  colors: Float32Array;
  scales: Float32Array;
  colorBounds: { min: number; max: number };
  metrics: EmergenceMetrics;
  diagnostics: Record<string, string>;
  fps: number;
}
