import type { FrameSnapshot, WorldConfig } from '../engine/types';
import { PRESETS } from '../presets/presets';

export interface TopBarProps {
  config: WorldConfig;
  playing: boolean;
  snapshot: FrameSnapshot | null;
  presetId: string;
  onConfig: (patch: Partial<WorldConfig>) => void;
  onTogglePlaying: () => void;
  onStep: () => void;
  onReset: () => void;
  onPreset: (id: string) => void;
  onResetDefault: () => void;
}
export function TopBar({ config, playing, snapshot, presetId, onConfig, onTogglePlaying,
  onStep, onReset, onPreset, onResetDefault }: TopBarProps) {
  const preset = PRESETS.find(item => item.id === presetId) ?? PRESETS[0];
  const counts = [...new Set([600, 1200, 1800, 3000, 5000, 8000, config.count])].sort((a, b) => a - b);
  return <header className="top-bar">
    <div className="brand"><h1>[EMERGENCING]</h1><span>2D / 3D PARTICLE ANALYZER</span></div>
    <div className="top-controls">
      <div className="control-row">
        <div className="button-group" aria-label="Dimensions">{([2, 3] as const).map(dim =>
          <button key={dim} aria-pressed={config.dim === dim} onClick={() => onConfig({ dim })}>[{dim}D]</button>)}</div>
        <div className="button-group" aria-label="Playback">
          <button className="primary" onClick={onTogglePlaying}>{playing ? '[PAUSE]' : '[PLAY]'}</button>
          <button onClick={onStep}>[STEP]</button><button onClick={onReset}>[RESET]</button>
        </div>
        <label className="inline-label">PARTICLES <select aria-label="Particle count" value={config.count}
          onChange={event => onConfig({ count: Number(event.target.value) })}>
          {counts.map(count => <option key={count} value={count}>{count}</option>)}
        </select></label>
        <div className="button-group" aria-label="Boundary">{(['wrap', 'bounce'] as const).map(boundary =>
          <button key={boundary} aria-pressed={config.boundary === boundary} onClick={() => onConfig({ boundary })}>[{boundary.toUpperCase()}]</button>)}</div>
        <div className="button-group" aria-label="Particle colors">{(['group', 'speed', 'density'] as const).map(colorMode =>
          <button key={colorMode} aria-pressed={config.colorMode === colorMode} onClick={() => onConfig({ colorMode })}>[{colorMode.toUpperCase()}]</button>)}</div>
      </div>
      <div className="control-row preset-row">
        <label className="inline-label">PRESET <select aria-label="Simulation preset" value={presetId} onChange={event => onPreset(event.target.value)}>
          {PRESETS.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <span className="preset-summary">{preset.summary}</span>
        <button onClick={onResetDefault}>[RESET DEFAULT]</button>
      </div>
    </div>
    <output className="telemetry" aria-label="Live telemetry">
      TICK {snapshot?.tick ?? 0} | {snapshot?.count ?? config.count} PARTICLES | {Math.round(snapshot?.fps ?? 0)} FPS | SELECTED {snapshot?.selectedCount ?? 0}
    </output>
  </header>;
}
