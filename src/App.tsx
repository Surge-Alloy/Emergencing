import { useCallback, useEffect, useRef, useState } from 'react';
import type { RuleKind, RuleSpec, WorldConfig } from './engine/types';
import { DEFAULT_WORLD_CONFIG } from './engine/world';
import { cohesion, rainbow, type DslDraft } from './rules/dslExamples';
import { DslGuideModal } from './components/DslGuideModal';
import { DslIdeModal, type IdeTarget } from './components/DslIdeModal';
import { SimClient } from './worker/simClient';
import { GroupPanel } from './components/GroupPanel';
import { serializeRuleGroupFile, type RuleGroupFile } from './presets/ruleGroupFile';
import { PRESETS } from './presets/presets';
import { TopBar } from './components/TopBar';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ViewportCanvas } from './components/ViewportCanvas';
import { RuleWorkbench, NEW_RULE_CODE, NEW_COLOR_RULE_CODE, NEW_DSL_RULE_CODE, NEW_DSL_COLOR_RULE_CODE } from './components/RuleWorkbench';
import { MetricsPanel } from './components/MetricsPanel';
import {
  DevicePerformanceGuard,
  HOME_PROJECTS_URL,
  PERF_TRUST_STORAGE_KEY,
  probeCurrentDevice,
} from './components/DevicePerformanceGuard';
import { defaultWorkspace, newRuleId, supportsWebGpu, randomSubset, readWorkspace, WORKSPACE_KEY } from './workspace';

const IGPU_DISMISSED = 'emergencing:igpu-tip-dismissed';
const ENTRY_TIP_DISMISSED = 'emergencing:entry-tip-dismissed';

function dslRule(id: string, draft: DslDraft, count: number): RuleSpec {
  return { ...draft, id, enabled: true, language: 'dsl', paramValues: {},
    scope: { mode: 'all', groupsMask: 255, rangeStart: 0, rangeEnd: Math.max(0, count - 1) } };
}

export default function App() {
  const [igpuDismissed, setIgpuDismissed] = useState(() => {
    try { return sessionStorage.getItem(IGPU_DISMISSED) === '1'; } catch { return false; }
  });
  const [entryTipDismissed, setEntryTipDismissed] = useState(() => {
    try { return sessionStorage.getItem(ENTRY_TIP_DISMISSED) === '1'; } catch { return false; }
  });
  const [initial] = useState(readWorkspace);
  const [perfCheck, setPerfCheck] = useState(probeCurrentDevice);
  const [customPresets, setCustomPresets] = useState(initial.customPresets);
  const [presetId, setPresetId] = useState(initial.presetId);
  const [workspaceEpoch, setWorkspaceEpoch] = useState(0);
  const [state, setState] = useState<ReturnType<SimClient['getState']>>({
    overloadAlert: null, overloadProtectionEnabled: true,
    config: initial.config, rules: initial.rules, playing: !perfCheck.lowPerformance, snapshot: null, paramSpecs: {}, gpu: null,
  });
  const [ide, setIde] = useState<IdeTarget | null>(null);
  const [guide, setGuide] = useState(false);
  const sceneCounter = useRef(0);
  const [storageWarning, setStorageWarning] = useState('');
  const clientRef = useRef<SimClient | null>(null);
  const startPausedRef = useRef(perfCheck.lowPerformance);

  useEffect(() => {
    let active = true;
    const client = new SimClient(initial.config);
    clientRef.current = client;
    client.setRules(initial.rules);
    const unsubscribe = client.subscribe(next => { if (active) setState(next); });
    client.setPlaying(!startPausedRef.current);
    setState(client.getState());
    return () => { active = false; unsubscribe(); client.dispose(); clientRef.current = null; };
  }, [initial]);

  // Compare serialized workspace content, not frame object identity, before saving
  const serialized = JSON.stringify({ presetId, config: state.config, rules: state.rules, customPresets });
  useEffect(() => {
    try { localStorage.setItem(WORKSPACE_KEY, serialized); setStorageWarning(''); }
    catch { setStorageWarning('[本地存储不可用] 当前会话未持久化但可正常运行'); }
  }, [serialized]);

  const run = useCallback((action: (client: SimClient) => void) => {
    const client = clientRef.current;
    if (!client) return;
    action(client);
    setState(client.getState());
  }, []);

  const createNewScene = useCallback(() => {
    const count = state.config.count > 0 ? state.config.count : 1600;
    const stamp = Date.now().toString(36);
    let id: string, name: string;
    do {
      const n = ++sceneCounter.current;
      id = `custom-scene-${stamp}-${n}`;
      name = `新建场景 #${n}`;
    } while (customPresets.some(item => item.id === id || item.name === name));
    const newPreset: RuleGroupFile = {
      schemaVersion: 1, id, name, summary: '自定义实验场景 / 纯 DSL 运动与颜色起步模板',
      config: {
        ...DEFAULT_WORLD_CONFIG, dim: state.config.dim, count,
        computeBackend: state.snapshot?.activeBackend === 'webgpu' ||
          (state.config.computeBackend !== 'cpu' && supportsWebGpu()) ? 'webgpu' : 'auto',
        renderStyle: 'glow', colorMode: 'rule', boundary: 'wrap', spawnLayout: 'random', ticksPerSecond: 60,
        groups: [{ name: 'G0 主群', color: '#38bdf8', ratio: 100 }],
      },
      rules: [dslRule('starter-motion', cohesion, count), dslRule('starter-color', rainbow, count)],
    };
    setGuide(false);
    setIde(null);
    setCustomPresets(presets => [...presets, newPreset]);
    setPresetId(id);
    setWorkspaceEpoch(epoch => epoch + 1);
    run(client => {
      client.loadPreset(newPreset);
      client.setPlaying(!perfCheck.lowPerformance);
    });
  }, [customPresets, perfCheck.lowPerformance, run, state.config.count, state.config.dim,
    state.config.computeBackend, state.snapshot?.activeBackend]);

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        event.stopPropagation();
        createNewScene();
      }
    }
    window.addEventListener('keydown', keydown, { capture: true });
    return () => window.removeEventListener('keydown', keydown, true);
  }, [createNewScene]);

  const applyDsl = (id: string, draft: DslDraft) => run(client => {
    const { rules, config } = client.getState();
    const existing = rules.find(rule => rule.id === id);
    client.setRules(existing ? rules.map(rule => rule === existing ? { ...rule, ...draft, language: 'dsl' } : rule)
      : [...rules, dslRule(id, draft, config.count)]);
    if (draft.kind === 'color' && config.colorMode !== 'rule') client.setConfig({ colorMode: 'rule' });
  });

  const onConfig = (patch: Partial<WorldConfig>) => run(client => {
    client.setConfig(patch);
    if (patch.count !== undefined) {
      const maxId = Math.max(0, patch.count - 1);
      const rules = client.getState().rules;
      if (rules.some(rule => rule.scope.rangeStart > maxId || rule.scope.rangeEnd > maxId)) {
        client.setRules(rules.map(rule => ({ ...rule, scope: { ...rule.scope,
          rangeStart: Math.min(rule.scope.rangeStart, maxId), rangeEnd: Math.min(rule.scope.rangeEnd, maxId) } })));
      }
    }
  });
  const onChangeRule = (id: string, patch: Partial<RuleSpec>) => run(client => {
    client.setRules(client.getState().rules.map(rule => rule.id === id ? { ...rule, ...patch } : rule));
  });
  const onPreset = (id: string) => {
    const preset = [...PRESETS, ...customPresets].find(item => item.id === id);
    if (!preset) return;
    setPresetId(id); setWorkspaceEpoch(epoch => epoch + 1);
    const nextPreset = preset.config.computeBackend === 'auto' && state.config.computeBackend === 'webgpu'
      ? { ...preset, config: { ...preset.config, computeBackend: 'webgpu' as const } }
      : preset;
    run(client => client.loadPreset(nextPreset));
  };
  const resetDefault = () => {
    const defaults = defaultWorkspace();
    setPresetId(defaults.presetId); setWorkspaceEpoch(epoch => epoch + 1);
    run(client => {
      client.setConfig(defaults.config); client.setRules(defaults.rules);
      client.reset(); client.setPlaying(true);
    });
  };
  const onAddRule = (kind: RuleKind = 'motion') => run(client => {
    const rules = client.getState().rules;
    const useDsl = rules.length > 0 && rules.every(r => r.language === 'dsl');
    client.setRules([...rules, { id: newRuleId(), name: kind === 'color' ? '自定义颜色规则' : '自定义运动规则', enabled: true, kind,
      language: useDsl ? 'dsl' : 'js', scope: { mode: 'all', groupsMask: 255, rangeStart: 0, rangeEnd: Math.max(0, state.config.count - 1) },
      code: kind === 'color' ? (useDsl ? NEW_DSL_COLOR_RULE_CODE : NEW_COLOR_RULE_CODE) : (useDsl ? NEW_DSL_RULE_CODE : NEW_RULE_CODE), paramValues: {} }]);
    if (kind === 'color') client.setConfig({ colorMode: 'rule' });
  });

  const onImport = (file: RuleGroupFile) => {
    const existing = new Set([...PRESETS, ...customPresets].map(preset => preset.id));
    let id = file.id;
    for (let suffix = 1; existing.has(id); suffix++) id = `imported-${file.id.slice(0, 100)}-${suffix}`;
    const imported = { ...file, id };
    setCustomPresets(presets => [...presets, imported]); setPresetId(id); setWorkspaceEpoch(epoch => epoch + 1);
    run(client => client.loadPreset(imported));
  };
  const onExport = () => {
    const current = clientRef.current?.getState() ?? state;
    const preset = [...PRESETS, ...customPresets].find(item => item.id === presetId) ?? PRESETS[0];
    const raw = serializeRuleGroupFile(preset, current.config, current.rules);
    const url = URL.createObjectURL(new Blob([raw], { type: 'application/json;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url; link.download = `${presetId.replace(/[^a-zA-Z0-9_-]/g, '_')}.emergencing.json`;
    try { document.body.append(link); link.click(); }
    finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 0); }
  };

  const onTrustDevice = () => {
    try { sessionStorage.setItem(PERF_TRUST_STORAGE_KEY, '1'); } catch { /* ignore */ }
    setPerfCheck({ lowPerformance: false, reasons: [] });
    run(client => client.setPlaying(true));
  };
  const onExitDevice = () => {
    if (typeof window === 'undefined') return;
    if (document.referrer && document.referrer.includes('xn--mjrp95en9e.vip') && window.history.length > 1) {
      window.history.back();
      return;
    }
    window.location.href = HOME_PROJECTS_URL;
  };

  return <main className="laboratory">
    {perfCheck.lowPerformance && <DevicePerformanceGuard reasons={perfCheck.reasons} onTrust={onTrustDevice} onExit={onExitDevice} />}
    <TopBar config={state.config} playing={state.playing} snapshot={state.snapshot} presetId={presetId} onConfig={onConfig}
      onNewScene={createNewScene} onOpenDslGuide={() => setGuide(true)} onOpenDslIde={() => setIde({})}
      onTogglePlaying={() => run(client => client.togglePlaying())} onStep={() => run(client => client.stepOnce())}
      onReset={() => run(client => client.reset())} onPreset={onPreset} onResetDefault={resetDefault} customPresets={customPresets} onImport={onImport} onExport={onExport} />
    <section className="simulation-area" aria-label="粒子涌现分析器">
      <div className="viewport-shell">
        <div className="viewport-heading"><span className="status-light" /><span>[实时场域] {state.config.dim}D / Y轴向上</span>
          <span className="muted">同步双缓冲规则引擎</span></div>
        {!entryTipDismissed && <div className="entry-tip-banner" role="status">
          <span>[使用建议] 推荐优先使用DSL规则群及webGPU哦</span>
          <button type="button" onClick={() => {
            try { sessionStorage.setItem(ENTRY_TIP_DISMISSED, '1'); } catch { /* 会话存储不可用 */ }
            setEntryTipDismissed(true);
          }}>[知道了]</button>
        </div>}
        {state.overloadAlert && <div className="overload-banner" role="alert">
          <span>{state.overloadAlert}</span>
          <button type="button" className="primary" onClick={() => run(c => c.resumeFromOverload(false))}>[继续演算]</button>
          {state.config.count > 600 && <button type="button" onClick={() => run(c => c.resumeFromOverload(true))}>[粒子减半并继续]</button>}
          <button type="button" onClick={() => run(c => { c.setOverloadProtection(false); c.setPlaying(true); })}>[本次忽略过载保护]</button>
          <button type="button" onClick={() => run(c => c.dismissOverloadAlert())}>[关闭提示]</button>
        </div>}
        {state.snapshot?.activeBackend === 'webgpu' && state.snapshot.gpuIntegrated && !igpuDismissed &&
          <div className="igpu-banner" role="status">
            <span>[集显运行提示] 当前 WebGPU 绑定在集成显卡{state.snapshot.gpuAdapter && ' (' + state.snapshot.gpuAdapter + ')'} / 可在 Windows 设置 -&gt; 系统 -&gt; 屏幕 -&gt; 显示卡 将浏览器设为高性能独显后输入 edge://restart 或 chrome://restart 重启浏览器切换独显</span>
            <button type="button" onClick={() => {
              try { sessionStorage.setItem(IGPU_DISMISSED, '1'); } catch { /* 会话存储不可用 */ }
              setIgpuDismissed(true);
            }}>[知道了]</button>
          </div>}
        {storageWarning && <div className="storage-warning" role="status">{storageWarning}</div>}
        <div className="viewport-content"><ErrorBoundary label="视口"><ViewportCanvas renderStyle={state.config.renderStyle} snapshot={state.snapshot} dim={state.config.dim} bounds={state.config.bounds}
          accelerator={state.gpu}
          onBoxSelectRect={(rect, project, additive) => clientRef.current?.selectParticlesInRect(rect, project, additive) ?? Promise.resolve([])}
          onBoxSelect={(ids, additive) => run(client => client.selectParticles(ids, additive))}
          onClearSelection={() => run(client => client.clearSelection())} /></ErrorBoundary></div>
      </div>
      <MetricsPanel key={`${workspaceEpoch}:${state.config.seed}:${state.config.dim}:${state.config.count}`}
        snapshot={state.snapshot} config={state.config} onConfig={onConfig} />
    </section>
    <div className="right-sidebar"><GroupPanel groups={state.config.groups} count={state.config.count} onChange={groups => onConfig({ groups })} />
    <RuleWorkbench groups={state.config.groups} key={workspaceEpoch} rules={state.rules} count={state.config.count}
      selectedCount={state.snapshot?.selectedCount ?? 0} diagnostics={state.snapshot?.diagnostics ?? {}} paramSpecs={state.paramSpecs}
      onOpenDslIde={(ruleId, draftCode) => setIde({ ruleId, draftCode })}
      onChangeRule={onChangeRule} onAddRule={onAddRule}
      onDeleteRule={id => run(client => client.setRules(client.getState().rules.filter(rule => rule.id !== id)))}
      onUpdateParams={(id, values) => run(client => client.updateRuleParams(id, values))}
      onRandomSelection={() => run(client => client.selectParticles(randomSubset(client.getState().config.count)))}
      onClearSelection={() => run(client => client.clearSelection())} /></div>
    {guide && <DslGuideModal onClose={() => setGuide(false)}
      onOpenExample={example => { setGuide(false); setIde({ example }); }} />}
    {ide && <DslIdeModal {...ide} rules={state.rules} onClose={() => setIde(null)} onApply={applyDsl} />}
  </main>;
}
