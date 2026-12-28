import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { RuleParamSpec, RuleScope, RuleSpec } from '../engine/types';
import { ErrorBoundary } from './ErrorBoundary';
import { CodeEditor, PARTICLE_COMPLETIONS } from './CodeEditor';
import { formatValue } from '../format';
import { sanitizeRuleName } from '../workspace';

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
  return <article className={`rule-card ${rule.enabled ? '' : 'rule-disabled'}`} aria-label={`规则 ${rule.name}`}>
    <div className="rule-heading">
      <button aria-label={`切换规则 ${rule.name}`} aria-pressed={rule.enabled} onClick={() => onChangeRule(rule.id, { enabled: !rule.enabled })}>
        {rule.enabled ? '[启用]' : '[停用]'}</button>
      <input className="rule-name" aria-label="规则名称" value={rule.name} maxLength={100}
        onChange={event => onChangeRule(rule.id, { name: sanitizeRuleName(event.target.value) })} />
      <button className="danger" aria-label={`删除规则 ${rule.name}`} onClick={() => onDeleteRule(rule.id)}>[删除]</button>
    </div>
    <div className="rule-meta">
      <div className="button-group" aria-label="规则语言">
        <button aria-pressed={rule.language === 'js'} onClick={() => onChangeRule(rule.id, { language: 'js' })}>[JS 规则]</button>
        <button aria-pressed={rule.language === 'dsl'} onClick={() => onChangeRule(rule.id, { language: 'dsl' })}>[DSL 二期预留]</button>
      </div>
      <span className={draft !== rule.code ? 'badge dirty' : 'badge saved'}>{draft !== rule.code ? '[待应用修改]' : '[已生效]'}</span>
    </div>
    <div className="scope-block">
      <span className="field-label">作用范围</span>
      <div className="button-group scope-modes">{(['all', 'groups', 'selected', 'range'] as const).map(mode =>
        <button key={mode} aria-pressed={rule.scope.mode === mode} onClick={() => scope({ mode })}>{mode === 'all' ? '[全部粒子]' : mode === 'groups' ? '[指定分组]' : mode === 'selected' ? '[框选子集]' : '[ID 区间]'}</button>)}</div>
      {rule.scope.mode === 'groups' && <div className="group-chips">{GROUP_COLORS.map((color, index) =>
        <button key={index} className="group-chip" style={{ '--group-color': color } as CSSProperties}
          aria-pressed={!!(rule.scope.groupsMask & (1 << index))}
          onClick={() => scope({ groupsMask: rule.scope.groupsMask ^ (1 << index) })}>[G{index}]</button>)}</div>}
      {rule.scope.mode === 'selected' && <p className="hint">按住 Shift 在视口拖拽框选 / 或点击上方随机抽选</p>}
      {rule.scope.mode === 'range' && <div className="range-ids">
        <label>起始 ID <input aria-label="起始粒子 ID" type="number" min={0} max={Math.max(0, count - 1)} step={1}
          value={rule.scope.rangeStart} onChange={event => { const start = clampId(event.target.value); scope({ rangeStart: start, rangeEnd: Math.max(start, rule.scope.rangeEnd) }); }} /></label>
        <label>结束 ID <input aria-label="结束粒子 ID" type="number" min={0} max={Math.max(0, count - 1)} step={1}
          value={rule.scope.rangeEnd} onChange={event => { const end = clampId(event.target.value); scope({ rangeEnd: end, rangeStart: Math.min(end, rule.scope.rangeStart) }); }} /></label>
      </div>}
    </div>
    <ErrorBoundary label="编辑器"><CodeEditor value={draft} onChange={change} onApply={apply} /></ErrorBoundary>
    <button className="apply-button" onClick={apply}>[应用规则 / Ctrl+Enter]</button>
    {diagnostic && <div className="diagnostic" role="alert">{diagnostic}</div>}
    {specs.length > 0 && <section className="parameters" aria-label="实时规则参数">
      <div className="section-label">实时参数滑块 / 免重编译热调</div>
      {specs.map(param => {
        const value = rule.paramValues[param.key] ?? param.defaultValue;
        return <div className="parameter" key={param.key}>
          <label htmlFor={`${rule.id}-${param.key}`}>[{param.key}]</label><output>{formatValue(value)}</output>
          <button aria-label={`恢复 ${param.key} 默认值`} onClick={() => onUpdateParams(rule.id, { [param.key]: param.defaultValue })}>[默认]</button>
          <input id={`${rule.id}-${param.key}`} type="range" min={param.min} max={param.max} step={param.step} value={value}
            onChange={event => onUpdateParams(rule.id, { [param.key]: Number(event.target.value) })} />
        </div>;
      })}
    </section>}
  </article>;
}

export function RuleWorkbench(props: RuleWorkbenchProps) {
  const [showApi, setShowApi] = useState(false);
  return <aside className="workbench" aria-label="规则工作台">
    <div className="workbench-header"><h2>[规则栈]</h2><span className="muted">{props.rules.length} 条规则</span>
      <button onClick={props.onAddRule}>[+ 新增规则]</button>
      <button aria-expanded={showApi} aria-controls="api-reference" onClick={() => setShowApi(value => !value)}>[接口速查]</button></div>
    {showApi && <section className="api-reference" id="api-reference" aria-label="粒子规则接口">
      <h3>[JS 规则接口] 只读快照输入 / 同步累加输出 | 代码保持纯英文免切输入法</h3>
      <pre>{API_EXAMPLES}</pre>
      <div className="hint">统一 Y 轴向上 / 2D 自动锁定 Z = 0 / 分组掩码 G0=1 G1=2 G2=4 G3=8</div>
      <dl>{PARTICLE_COMPLETIONS.map(item => <div key={item.label}><dt>{item.label}</dt><dd>{item.detail}</dd></div>)}</dl>
    </section>}
    <section className="selection-helper" aria-label="粒子选择工具">
      <output>当前已选子集: {props.selectedCount}</output>
      <div className="control-row"><button onClick={props.onRandomSelection}>[随机抽选 15%]</button>
        <button onClick={props.onClearSelection}>[清空选择]</button></div>
    </section>
    {props.diagnostics.$worker && <div className="diagnostic worker-diagnostic" role="alert">{props.diagnostics.$worker}</div>}
    <div className="rule-list">
      {props.rules.length === 0 && <div className="empty-state">[暂无规则] 粒子作自由惯性运动 / 点击上方新增规则开始实验</div>}
      {props.rules.map(rule => <RuleCard key={rule.id} rule={rule} count={props.count} diagnostic={props.diagnostics[rule.id]}
        specs={props.paramSpecs[rule.id] ?? []} onChangeRule={props.onChangeRule} onDeleteRule={props.onDeleteRule} onUpdateParams={props.onUpdateParams} />)}
    </div>
  </aside>;
}

