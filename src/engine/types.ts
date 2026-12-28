export type Dimension = 2 | 3;
export type BoundaryMode = 'wrap' | 'bounce';
export type ColorMode = 'group' | 'speed' | 'density';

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
}

export type RuleLanguage = 'js' | 'dsl';

export interface RuleScope {
  mode: 'all' | 'groups' | 'selected' | 'range';
  groupsMask: number;
  rangeStart: number;
  rangeEnd: number;
}

export interface RuleParamSpec {
  key: string;
  defaultValue: number;
  min: number;
  max: number;
  step: number;
}

export interface RuleSpec {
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
  tick: number;
  dim: Dimension;
  count: number;
  bounds: WorldBounds;
  selectedCount: number;
  positions: Float32Array;
  colors: Float32Array;
  metrics: EmergenceMetrics;
  diagnostics: Record<string, string>;
  fps: number;
}
