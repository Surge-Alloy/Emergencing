import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { RuleParamSpec, RuleScope, RuleSpec } from '../engine/types';
import { ErrorBoundary } from './ErrorBoundary';
import { CodeEditor, PARTICLE_COMPLETIONS } from './CodeEditor';
import { formatValue } from '../format';

export const NEW_RULE_CODE = `// Custom particle rule
const gain = param('gain', 1.0, 0, 10, 0.1);
const nb = ctx.nearest(8, 90);
if (nb.count > 0) {
  p.steerToward(nb.meanPos(), gain);
}`;
export const API_EXAMPLES = `// Read-only snapshot / synchronous actions
const gain = param('gain', 1.0, 0, 10, 0.1);
const nb = ctx.nearest(8, 90, ctx.ALL);
if (nb.count > 0) p.steerToward(nb.meanPos(), gain);
p.addAccel(0, -9.8, 0);
// Scratch vectors are valid for this particle invocation only
p.addAccelVec(ctx.vec(1, 0, 0), gain);
// Memory slots 0..3 persist across ticks
p.setMem(0, p.getMem(0) + ctx.dt);`;
export const GROUP_COLORS = ['#38bdf8', '#f59e0b', '#10b981', '#fb7185'];

export interface RuleWorkbenchProps {
  rules: RuleSpec[];
  count: number;
  selectedCount: number;
  diagnostics: Record<string, string>;
  paramSpecs: Record<string, RuleParamSpec[]>;
  onChangeRule: (id: string, patch: Partial<RuleSpec>) => void;
  onAddRule: () => void;
  onDeleteRule: (id: string) => void;
  onUpdateParams: (id: string, values: Record<string, number>) => void;
  onRandomSelection: () => void;
  onClearSelection: () => void;
}

function RuleCard({ rule, count, diagnostic, specs, onChangeRule, onDeleteRule, onUpdateParams }: {
  rule: RuleSpec; count: number; diagnostic?: string; specs: RuleParamSpec[];
} & Pick<RuleWorkbenchProps, 'onChangeRule' | 'onDeleteRule' | 'onUpdateParams'>) {
  const [draft, setDraft] = useState(rule.code);
  const draftRef = useRef(draft);
  const lastCode = useRef(rule.code);
  useEffect(() => {
    if (draftRef.current === lastCode.current) { draftRef.current = rule.code; setDraft(rule.code); }
    lastCode.current = rule.code;
  }, [rule.code]);
  const change = (next: string) => { draftRef.current = next; setDraft(next); };
  const apply = () => onChangeRule(rule.id, { code: draftRef.current });
  const scope = (patch: Partial<RuleScope>) => onChangeRule(rule.id, { scope: { ...rule.scope, ...patch } });
  const clampId = (value: string) => Math.max(0, Math.min(Math.max(0, count - 1), Math.trunc(Number(value) || 0)));
  return <article className={`rule-card ${rule.enabled ? '' : 'rule-disabled'}`} aria-label={`Rule ${rule.name}`}>
    <div className="rule-heading">
      <button aria-label={`Enable ${rule.name}`} aria-pressed={rule.enabled} onClick={() => onChangeRule(rule.id, { enabled: !rule.enabled })}>
        {rule.enabled ? '[ON]' : '[OFF]'}</button>
      <input className="rule-name" aria-label="Rule name" value={rule.name} maxLength={100}
        onChange={event => onChangeRule(rule.id, { name: event.target.value.replace(/[^\x20-\x7E]/g, '').replace(/\.+\s*$/g, '') })} />
      <button className="danger" aria-label={`Delete ${rule.name}`} onClick={() => onDeleteRule(rule.id)}>[DELETE]</button>
    </div>
    <div className="rule-meta">
      <div className="button-group" aria-label="Rule language">
        <button aria-pressed={rule.language === 'js'} onClick={() => onChangeRule(rule.id, { language: 'js' })}>[JS]</button>
        <button aria-pressed={rule.language === 'dsl'} onClick={() => onChangeRule(rule.id, { language: 'dsl' })}>[DSL PHASE-2]</button>
      </div>
      <span className={draft !== rule.code ? 'badge dirty' : 'badge saved'}>{draft !== rule.code ? '[DIRTY / UNSAVED]' : '[APPLIED]'}</span>
    </div>
    <div className="scope-block">
      <span className="field-label">TARGET SCOPE</span>
      <div className="button-group scope-modes">{(['all', 'groups', 'selected', 'range'] as const).map(mode =>
        <button key={mode} aria-pressed={rule.scope.mode === mode} onClick={() => scope({ mode })}>[{mode.toUpperCase()}]</button>)}</div>
      {rule.scope.mode === 'groups' && <div className="group-chips">{GROUP_COLORS.map((color, index) =>
        <button key={index} className="group-chip" style={{ '--group-color': color } as CSSProperties}
          aria-pressed={!!(rule.scope.groupsMask & (1 << index))}
          onClick={() => scope({ groupsMask: rule.scope.groupsMask ^ (1 << index) })}>[G{index}]</button>)}</div>}
      {rule.scope.mode === 'selected' && <p className="hint">SHIFT+DRAG VIEWPORT TO SELECT / OR USE RANDOM SUBSET</p>}
      {rule.scope.mode === 'range' && <div className="range-ids">
        <label>START ID <input aria-label="Start particle ID" type="number" min={0} max={Math.max(0, count - 1)} step={1}
          value={rule.scope.rangeStart} onChange={event => { const start = clampId(event.target.value); scope({ rangeStart: start, rangeEnd: Math.max(start, rule.scope.rangeEnd) }); }} /></label>
        <label>END ID <input aria-label="End particle ID" type="number" min={0} max={Math.max(0, count - 1)} step={1}
          value={rule.scope.rangeEnd} onChange={event => { const end = clampId(event.target.value); scope({ rangeEnd: end, rangeStart: Math.min(end, rule.scope.rangeStart) }); }} /></label>
      </div>}
    </div>
    <ErrorBoundary label="EDITOR"><CodeEditor value={draft} onChange={change} onApply={apply} /></ErrorBoundary>
    <button className="apply-button" onClick={apply}>[APPLY RULE / CTRL+ENTER]</button>
    {diagnostic && <div className="diagnostic" role="alert">{diagnostic}</div>}
    {specs.length > 0 && <section className="parameters" aria-label="Live rule parameters">
      <div className="section-label">LIVE PARAMETERS / NO RECOMPILE</div>
      {specs.map(param => {
        const value = rule.paramValues[param.key] ?? param.defaultValue;
        return <div className="parameter" key={param.key}>
          <label htmlFor={`${rule.id}-${param.key}`}>[{param.key}]</label><output>{formatValue(value)}</output>
          <button aria-label={`Reset ${param.key} to default`} onClick={() => onUpdateParams(rule.id, { [param.key]: param.defaultValue })}>[DEFAULT]</button>
          <input id={`${rule.id}-${param.key}`} type="range" min={param.min} max={param.max} step={param.step} value={value}
            onChange={event => onUpdateParams(rule.id, { [param.key]: Number(event.target.value) })} />
        </div>;
      })}
    </section>}
  </article>;
}

export function RuleWorkbench(props: RuleWorkbenchProps) {
  const [showApi, setShowApi] = useState(false);
  return <aside className="workbench" aria-label="Rule workbench">
    <div className="workbench-header"><h2>[RULE STACK]</h2><span className="muted">{props.rules.length} RULES</span>
      <button onClick={props.onAddRule}>[+ ADD RULE]</button>
      <button aria-expanded={showApi} aria-controls="api-reference" onClick={() => setShowApi(value => !value)}>[API REF]</button></div>
    {showApi && <section className="api-reference" id="api-reference" aria-label="Particle API reference">
      <h3>[JS] SNAPSHOT IN / ACCUMULATORS OUT</h3>
      <pre>{API_EXAMPLES}</pre>
      <div className="hint">Y-UP / 2D ENFORCES Z = 0 / GROUP MASKS 1, 2, 4, 8</div>
      <dl>{PARTICLE_COMPLETIONS.map(item => <div key={item.label}><dt>{item.label}</dt><dd>{item.detail}</dd></div>)}</dl>
    </section>}
    <section className="selection-helper" aria-label="Selection helpers">
      <output>SELECTED SUBSET: {props.selectedCount}</output>
      <div className="control-row"><button onClick={props.onRandomSelection}>[SELECT RANDOM 15%]</button>
        <button onClick={props.onClearSelection}>[CLEAR SELECTION]</button></div>
    </section>
    {props.diagnostics.$worker && <div className="diagnostic worker-diagnostic" role="alert">{props.diagnostics.$worker}</div>}
    <div className="rule-list">
      {props.rules.length === 0 && <div className="empty-state">[NO RULES] FREE PARTICLE MOTION / ADD A RULE TO BEGIN</div>}
      {props.rules.map(rule => <RuleCard key={rule.id} rule={rule} count={props.count} diagnostic={props.diagnostics[rule.id]}
        specs={props.paramSpecs[rule.id] ?? []} onChangeRule={props.onChangeRule} onDeleteRule={props.onDeleteRule} onUpdateParams={props.onUpdateParams} />)}
    </div>
  </aside>;
}

