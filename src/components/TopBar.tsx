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
    <div className="brand"><h1>[涌现分析器]</h1><span>EMERGENCING // 2D / 3D 粒子规则实验台</span></div>
    <div className="top-controls">
      <div className="control-row">
        <div className="button-group" aria-label="空间维度">{([2, 3] as const).map(dim =>
          <button key={dim} aria-pressed={config.dim === dim} onClick={() => onConfig({ dim })}>[{dim}D]</button>)}</div>
        <div className="button-group" aria-label="仿真控制">
          <button className="primary" onClick={onTogglePlaying}>{playing ? '[暂停]' : '[运行]'}</button>
          <button onClick={onStep}>[单步]</button><button onClick={onReset}>[重置]</button>
        </div>
        <label className="inline-label">粒子数 <select aria-label="粒子数量" value={config.count}
          onChange={event => onConfig({ count: Number(event.target.value) })}>
          {counts.map(count => <option key={count} value={count}>{count}</option>)}
        </select></label>
        <div className="button-group" aria-label="边界模式">{(['wrap', 'bounce'] as const).map(boundary =>
          <button key={boundary} aria-pressed={config.boundary === boundary} onClick={() => onConfig({ boundary })}>{boundary === 'wrap' ? '[环面穿越]' : '[弹性边界]'}</button>)}</div>
        <div className="button-group" aria-label="着色模式">{(['group', 'speed', 'density'] as const).map(colorMode =>
          <button key={colorMode} aria-pressed={config.colorMode === colorMode} onClick={() => onConfig({ colorMode })}>{colorMode === 'group' ? '[按分组]' : colorMode === 'speed' ? '[按速率]' : '[按密度]'}</button>)}</div>
      </div>
      <div className="control-row preset-row">
        <label className="inline-label">预设方案 <select aria-label="预设方案" value={presetId} onChange={event => onPreset(event.target.value)}>
          {PRESETS.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <span className="preset-summary">{preset.summary}</span>
        <button onClick={onResetDefault}>[恢复默认]</button>
      </div>
    </div>
    <output className="telemetry" aria-label="实时状态">
      步数 {snapshot?.tick ?? 0} | 粒子 {snapshot?.count ?? config.count} | {Math.round(snapshot?.fps ?? 0)} FPS | 已选 {snapshot?.selectedCount ?? 0}
    </output>
  </header>;
}
