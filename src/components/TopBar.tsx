import { useEffect, useRef, useState } from 'react';
import { MAX_PARTICLES, type FrameSnapshot, type WorldConfig } from '../engine/types';
import { parseRuleGroupFile, type RuleGroupFile } from '../presets/ruleGroupFile';
import { formatValue } from '../format';
import { PRESETS } from '../presets/presets';

export interface TopBarProps {
  config: WorldConfig;
  customPresets?: RuleGroupFile[];
  onNewScene?: () => void;
  onOpenDslIde?: () => void;
  onOpenDslGuide?: () => void;
  onImport?: (file: RuleGroupFile) => void;
  onExport?: () => void;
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
  onStep, onReset, onPreset, onResetDefault, customPresets = [], onImport, onExport, onNewScene, onOpenDslIde, onOpenDslGuide }: TopBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [fileWarning, setFileWarning] = useState('');
  const [countInput, setCountInput] = useState(String(config.count));
  useEffect(() => setCountInput(String(config.count)), [config.count]);
  function commitCustomCount() {
    const parsed = Number(countInput.trim());
    if (!countInput.trim() || !Number.isFinite(parsed)) {
      setCountInput(String(config.count));
      return;
    }
    const next = Math.max(1, Math.min(MAX_PARTICLES, Math.round(parsed)));
    setCountInput(String(next));
    if (next !== config.count) onConfig({ count: next });
  }
  const presets = [...PRESETS, ...customPresets];
  const isDslPreset = (item: (typeof presets)[number]) => item.rules.length > 0 && item.rules.every(r => r.language === 'dsl');
  const dslPresets = PRESETS.filter(isDslPreset);
  const otherPresets = PRESETS.filter(item => !isDslPreset(item));
  const importFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const raw = typeof file.text === 'function' ? await file.text() : await new Promise<string>((resolve, reject) => {
        const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = reject; reader.readAsText(file);
      });
      const parsed = parseRuleGroupFile(raw);
      if (!parsed) throw new Error('规则群格式无效');
      onImport?.(parsed); setFileWarning('');
    } catch { setFileWarning('[导入失败] 请检查规则群版本 / 分组配置 / ASCII 代码'); }
  };
  const preset = presets.find(item => item.id === presetId) ?? PRESETS[0];
  const counts = [...new Set([600, 729, 1200, 1800, 3000, 4096, 5000, 8000, 16384, 32768, MAX_PARTICLES, config.count])].sort((a, b) => a - b);
  return <header className="top-bar">
    <div className="brand">
      <div className="brand-row">
        <h1>[涌现分析器]</h1>
        <a className="brand-back" href="https://xn--mjrp95en9e.vip/projects">[← 返回猫窝匠]</a>
      </div>
      <span>EMERGENCING // 2D / 3D 粒子规则实验台</span>
    </div>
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
        <div className="button-group">
          <input type="number" className="custom-count-input" aria-label="自定义粒子数量"
            title="自定义粒子数 (1 ~ 65536) 回车或失焦生效" min={1} max={MAX_PARTICLES} step={1} value={countInput}
            onChange={event => setCountInput(event.target.value)} onBlur={commitCustomCount}
            onKeyDown={event => {
              if (event.key === 'Enter') commitCustomCount();
              if (event.key === 'Escape') setCountInput(String(config.count));
            }} />
          {countInput.trim() !== String(config.count) && <button type="button"
            onMouseDown={event => event.preventDefault()} onClick={commitCustomCount}>[设定]</button>}
        </div>
        <div className="button-group" aria-label="边界模式">{(['wrap', 'bounce'] as const).map(boundary =>
          <button key={boundary} aria-pressed={config.boundary === boundary} onClick={() => onConfig({ boundary })}>{boundary === 'wrap' ? '[环面穿越]' : '[弹性边界]'}</button>)}</div>
        <div className="button-group" aria-label="着色模式">{(['group', 'speed', 'density', 'rule'] as const).map(colorMode =>
          <button key={colorMode} aria-pressed={config.colorMode === colorMode} onClick={() => onConfig({ colorMode })}>{colorMode === 'group' ? '[按分组]' : colorMode === 'speed' ? '[按速率]' : colorMode === 'density' ? '[按密度]' : '[规则着色]'}</button>)}</div>
        {(config.colorMode === 'speed' || config.colorMode === 'density') && <span className="color-bounds">
          量程 {formatValue(snapshot?.colorBounds.min ?? 0)} ~ {formatValue(snapshot?.colorBounds.max ?? 0)}</span>}
      </div>
      <div className="control-row preset-row">
        <label className="inline-label">预设方案 <select aria-label="预设方案" value={presetId} onChange={event => onPreset(event.target.value)}>
          <optgroup label="DSL 规则群 (推荐)">
            {dslPresets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </optgroup>
          <optgroup label="JS / 混合规则群">
            {otherPresets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </optgroup>
          {customPresets.length > 0 && <optgroup label="自定义 / 导入方案">
            {customPresets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </optgroup>}
        </select></label>
        <button type="button" className="new-scene-btn" aria-label="新建场景方案" title="开启全新场景方案 (Ctrl+N)" onClick={onNewScene}>[+ 新建场景]</button>
        <label className="inline-label">计算 <select aria-label="计算后端" value={config.computeBackend ?? 'auto'}
          onChange={event => onConfig({ computeBackend: event.target.value as WorldConfig['computeBackend'] })}>
          <option value="auto">自动</option><option value="webgpu">WebGPU</option><option value="cpu">CPU</option>
        </select></label>
        <label className="inline-label">渲染 <select aria-label="渲染样式" value={config.renderStyle ?? 'glow'}
          onChange={event => onConfig({ renderStyle: event.target.value as WorldConfig['renderStyle'] })}>
          <option value="glow">发光</option><option value="solid">实体</option>
        </select></label>
        <span className="preset-summary">{preset.summary}</span>
        <input ref={inputRef} type="file" hidden aria-label="规则群文件" accept=".json,.emergencing.json"
          onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; void importFile(file); }} />
        <button onClick={() => inputRef.current?.click()}>[导入规则群]</button>
        <button onClick={() => { try { onExport?.(); setFileWarning(''); } catch { setFileWarning('[导出失败] 请检查规则配置与浏览器下载权限'); } }}>[导出规则群]</button>
        <button onClick={onResetDefault}>[恢复默认]</button>
      </div>
    </div>
    <div className="top-right-tools">
      <button type="button" onClick={onOpenDslIde}>[DSL IDE]</button>
      <button type="button" className="primary dsl-guide-btn" aria-haspopup="dialog" onClick={onOpenDslGuide}>[DSL 使用指南]</button>
    </div>
    {fileWarning && <div className="file-warning" role="alert">{fileWarning}</div>}
    <output className="telemetry" aria-label="实时状态">
      步数 {snapshot?.tick ?? 0} | 粒子 {snapshot?.count ?? config.count} | {Math.round(snapshot?.fps ?? 0)} FPS | 已选 {snapshot?.selectedCount ?? 0}
      {snapshot?.activeBackend && <span title={snapshot.backendNote}> | {snapshot.activeBackend !== 'webgpu' ? 'CPU' :
        !snapshot.gpuAdapter ? 'WebGPU' : snapshot.gpuIntegrated ? 'WebGPU [集显: ' + snapshot.gpuAdapter + ']' : 'WebGPU (' + snapshot.gpuAdapter + ')'}</span>}
    </output>
  </header>;
}
