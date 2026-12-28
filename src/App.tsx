import { useEffect, useRef, useState } from 'react';
import type { RuleSpec, WorldConfig } from './engine/types';
import { SimClient } from './worker/simClient';
import { PRESETS } from './presets/presets';
import { TopBar } from './components/TopBar';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ViewportCanvas } from './components/ViewportCanvas';
import { RuleWorkbench, NEW_RULE_CODE } from './components/RuleWorkbench';
import { MetricsPanel } from './components/MetricsPanel';
import { defaultWorkspace, randomSubset, readWorkspace, WORKSPACE_KEY } from './workspace';

export default function App() {
  const [initial] = useState(readWorkspace);
  const [presetId, setPresetId] = useState(initial.presetId);
  const [workspaceEpoch, setWorkspaceEpoch] = useState(0);
  const [state, setState] = useState<ReturnType<SimClient['getState']>>({
    config: initial.config, rules: initial.rules, playing: true, snapshot: null, paramSpecs: {},
  });
  const [storageWarning, setStorageWarning] = useState('');
  const clientRef = useRef<SimClient | null>(null);

  useEffect(() => {
    let active = true;
    const client = new SimClient(initial.config);
    clientRef.current = client;
    client.setRules(initial.rules);
    const unsubscribe = client.subscribe(next => { if (active) setState(next); });
    client.setPlaying(true);
    setState(client.getState());
    return () => { active = false; unsubscribe(); client.dispose(); clientRef.current = null; };
  }, [initial]);

  // Compare serialized workspace content, not frame object identity, before saving
  const serialized = JSON.stringify({ presetId, config: state.config, rules: state.rules });
  useEffect(() => {
    try { localStorage.setItem(WORKSPACE_KEY, serialized); setStorageWarning(''); }
    catch { setStorageWarning('[STORAGE UNAVAILABLE] WORKSPACE NOT SAVED / SESSION STILL ACTIVE'); }
  }, [serialized]);

  const run = (action: (client: SimClient) => void) => {
    const client = clientRef.current;
    if (!client) return;
    action(client);
    setState(client.getState());
  };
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
    const preset = PRESETS.find(item => item.id === id);
    if (!preset) return;
    setPresetId(id); setWorkspaceEpoch(epoch => epoch + 1);
    run(client => client.loadPreset(preset));
  };
  const resetDefault = () => {
    const defaults = defaultWorkspace();
    setPresetId(defaults.presetId); setWorkspaceEpoch(epoch => epoch + 1);
    run(client => {
      client.setConfig(defaults.config); client.setRules(defaults.rules);
      client.reset(); client.setPlaying(true);
    });
  };
  const onAddRule = () => run(client => {
    const rules = client.getState().rules;
    const id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    client.setRules([...rules, { id: `custom-${id}`, name: 'Custom Particle Rule', enabled: true,
      language: 'js', scope: { mode: 'all', groupsMask: 15, rangeStart: 0, rangeEnd: Math.max(0, state.config.count - 1) },
      code: NEW_RULE_CODE, paramValues: {} }]);
  });

  return <main className="laboratory">
    <TopBar config={state.config} playing={state.playing} snapshot={state.snapshot} presetId={presetId} onConfig={onConfig}
      onTogglePlaying={() => run(client => client.togglePlaying())} onStep={() => run(client => client.stepOnce())}
      onReset={() => run(client => client.reset())} onPreset={onPreset} onResetDefault={resetDefault} />
    <section className="simulation-area" aria-label="Particle analyzer">
      <div className="viewport-shell">
        <div className="viewport-heading"><span className="status-light" /><span>[LIVE FIELD] {state.config.dim}D / Y-UP</span>
          <span className="muted">SYNCHRONOUS RULE ENGINE</span></div>
        {storageWarning && <div className="storage-warning" role="status">{storageWarning}</div>}
        <div className="viewport-content"><ErrorBoundary label="VIEWPORT"><ViewportCanvas snapshot={state.snapshot} dim={state.config.dim} bounds={state.config.bounds}
          onBoxSelect={(ids, additive) => run(client => client.selectParticles(ids, additive))}
          onClearSelection={() => run(client => client.clearSelection())} /></ErrorBoundary></div>
      </div>
      <MetricsPanel key={`${workspaceEpoch}:${state.config.seed}:${state.config.dim}:${state.config.count}`}
        snapshot={state.snapshot} config={state.config} onConfig={onConfig} />
    </section>
    <RuleWorkbench key={workspaceEpoch} rules={state.rules} count={state.config.count}
      selectedCount={state.snapshot?.selectedCount ?? 0} diagnostics={state.snapshot?.diagnostics ?? {}} paramSpecs={state.paramSpecs}
      onChangeRule={onChangeRule} onAddRule={onAddRule}
      onDeleteRule={id => run(client => client.setRules(client.getState().rules.filter(rule => rule.id !== id)))}
      onUpdateParams={(id, values) => run(client => client.updateRuleParams(id, values))}
      onRandomSelection={() => run(client => client.selectParticles(randomSubset(client.getState().config.count)))}
      onClearSelection={() => run(client => client.clearSelection())} />
  </main>;
}
