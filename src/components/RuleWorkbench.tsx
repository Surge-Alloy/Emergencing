import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { DEFAULT_GROUPS, GROUP_PALETTE, type GroupSpec, type RuleKind, type RuleLanguage, type RuleParamSpec, type RuleScope, type RuleSpec } from '../engine/types';
import { ErrorBoundary } from './ErrorBoundary';
import { CodeEditor, DSL_COMPLETIONS, PARTICLE_COMPLETIONS } from './CodeEditor';
import { DslRuleCompiler } from '../rules/dslCompiler';
import { formatValue } from '../format';
import { sanitizeRuleName } from '../workspace';

export const NEW_RULE_CODE = `// Custom particle rule

const gain = param('gain', 1.0, 0, 10, 0.1);
const nb = ctx.nearest(8, 90);
if (nb.count > 0) {
  p.steerToward(nb.meanPos(), gain);
}`;
export const NEW_COLOR_RULE_CODE = `// Distance from swarm center controls the display

const radius = param('radius', 250, 1, 800, 1);
const gain = param('gain', 1, 0, 2, 0.05);
const t = Math.min(1, p.pos.sub(ctx.center).len() / radius);
p.setRgb(255 * t * gain, 180 * (1 - t), 255 * (1 - t));
p.setScale(0.6 + t);`;
export const API_EXAMPLES = `// Read-only snapshot / synchronous actions

const gain = param('gain', 1.0, 0, 10, 0.1);
const nb = ctx.nearest(8, 90, ctx.ALL);
if (nb.count > 0) p.steerToward(nb.meanPos(), gain);
p.addAccel(0, -9.8, 0);
// Scratch vectors are valid for this particle invocation only
p.addAccelVec(ctx.vec(1, 0, 0), gain);
// Memory slots 0..3 persist across ticks
p.setMem(0, p.getMem(0) + ctx.dt);
// Each motion rule commits memory before the next pass
if (nb.count > 0) p.setMem(1, nb.mem(0, 0));
const center = ctx.center;
const groupCenter = ctx.groupCenter(p.group);
const meanVel = ctx.meanVel;
const pitch = ctx.gridPitch;
const mask = ctx.G0 | ctx.G1 | ctx.G2 | ctx.G3 | ctx.G4 | ctx.G5 | ctx.G6 | ctx.G7;
p.setColor(0.2, 0.7, 1);
p.setRgb(56, 189, 248);
p.setHsl(200, 0.8, 0.6);
p.setScale(1);`;
export const NEW_DSL_RULE_CODE = `# EmergenceDSL motion rule

param radius = 90 [20 .. 200 : 1]
param gain = 1.2 [0 .. 5 : 0.05]
let nb = nearest(8, radius)
if nb.count > 0 {
  steer(nb.mean_pos, gain, 65)
}`;
export const NEW_DSL_COLOR_RULE_CODE = `# EmergenceDSL RGB display rule

param span = 250 [20 .. 800 : 5]
let t = clamp(dist(pos, center) / span, 0, 1)
color = rgb(255 * t, 185 * (1 - t), 255 * (1 - t))
scale = 0.65 + 0.75 * t`;
export const DSL_API_EXAMPLES = `# Read-only snapshot / synchronous vector outputs

param radius = 90 [20 .. 200 : 1]
param gain = 1.2 [0 .. 5 : 0.05]
let nb = nearest(8, radius, ALL)
if nb.count > 0 {
  steer(nb.mean_pos, gain, 65)
  align(norm(nb.mean_vel) * 60, gain, 80)
}
for n in nb {
  accel += -n.dir * max(0, 1 - n.dist / 24) * 40
}
let close = within(24, 32, G0 | G1)
accel += close.separation * 20
force += vec(0, -9.8, 0) * mass
vel_delta += vec(0, 0, 0)
damp(0.1)
mem[0] = mem[0] + dt
let t = clamp(dist(pos, center) / 250, 0, 1)
color = rgb(255 * t, 185 * (1 - t), 255 * (1 - t))
scale = 0.65 + 0.75 * t`;

export const GROUP_COLORS = GROUP_PALETTE;

export interface RuleWorkbenchProps {
  rules: RuleSpec[];
  groups?: GroupSpec[];
  count: number;
  selectedCount: number;
  diagnostics: Record<string, string>;
  paramSpecs: Record<string, RuleParamSpec[]>;
  onChangeRule: (id: string, patch: Partial<RuleSpec>) => void;
  onOpenDslIde?: (ruleId: string, draftCode?: string) => void;
  onAddRule: (kind?: RuleKind) => void;
  onDeleteRule: (id: string) => void;
  onUpdateParams: (id: string, values: Record<string, number>) => void;
  onRandomSelection: () => void;
  onClearSelection: () => void;
}

function RuleCard({ rule, count, groups, diagnostic, specs, onOpenDslIde, onChangeRule, onDeleteRule, onUpdateParams }: {
  rule: RuleSpec; count: number; groups: GroupSpec[]; diagnostic?: string; specs: RuleParamSpec[];
} & Pick<RuleWorkbenchProps, 'onOpenDslIde' | 'onChangeRule' | 'onDeleteRule' | 'onUpdateParams'>) {
  const [draft, setDraft] = useState(rule.code);
  const [preview, setPreview] = useState<'js' | 'wgsl' | null>(null);
  const previewId = useId();
  const liveCompile = useMemo(() => rule.language === 'dsl' ? new DslRuleCompiler().compile(draft) : null,
    [draft, rule.language]);
  const compiled = preview && liveCompile;
  const draftRef = useRef(draft);
  useEffect(() => {
    draftRef.current = rule.code;
    setDraft(rule.code);
  }, [rule.code]);
  const change = (next: string) => { draftRef.current = next; setDraft(next); };
  const apply = () => onChangeRule(rule.id, { code: draftRef.current });
  const switchLanguage = (language: RuleLanguage) => {
    if (language === rule.language) return;
    setPreview(null);
    const templates = language === 'dsl' ? [[NEW_RULE_CODE, NEW_DSL_RULE_CODE], [NEW_COLOR_RULE_CODE, NEW_DSL_COLOR_RULE_CODE]] :
      [[NEW_DSL_RULE_CODE, NEW_RULE_CODE], [NEW_DSL_COLOR_RULE_CODE, NEW_COLOR_RULE_CODE]];
    const replacement = templates.find(([source]) => source === draftRef.current)?.[1];
    if (replacement !== undefined) {
      change(replacement);
      onChangeRule(rule.id, { language, code: replacement, paramValues: {} });
    } else onChangeRule(rule.id, { language });
  };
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
      <button aria-label="切换规则类型" onClick={() => onChangeRule(rule.id, { kind: rule.kind === 'color' ? 'motion' : 'color' })}>
        {rule.kind === 'color' ? '[颜色规则]' : '[运动规则]'}</button>
      <div className="button-group" aria-label="规则语言">
        <button aria-pressed={rule.language === 'js'} onClick={() => switchLanguage('js')}>[JS 规则]</button>
        <button aria-pressed={rule.language === 'dsl'} onClick={() => switchLanguage('dsl')}>[DSL 规则]</button>
      </div>
      <span className={draft !== rule.code ? 'badge dirty' : 'badge saved'}>{draft !== rule.code ? '[待应用修改]' : '[已生效]'}</span>
    </div>
    <div className="scope-block">
      <span className="field-label">作用范围</span>
      <div className="button-group scope-modes">{(['all', 'groups', 'selected', 'range'] as const).map(mode =>
        <button key={mode} aria-pressed={rule.scope.mode === mode} onClick={() => scope({ mode })}>{mode === 'all' ? '[全部粒子]' : mode === 'groups' ? '[指定分组]' : mode === 'selected' ? '[框选子集]' : '[ID 区间]'}</button>)}</div>
      {rule.scope.mode === 'groups' && <div className="group-chips">{groups.map(({ color }, index) =>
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
    <ErrorBoundary label="编辑器"><CodeEditor language={rule.language} value={draft}
      errorLine={liveCompile && !liveCompile.ok ? liveCompile.errorLine : undefined} onChange={change} onApply={apply} /></ErrorBoundary>
    {liveCompile && <div className="compile-row">
      <span className={liveCompile.ok ? 'compile-ok' : 'compile-error'} role="status">
        {liveCompile.ok ? `[编译通过 / ${liveCompile.params.length} 参数 / WGSL 就绪]` : `[编译未通过 / 第 ${liveCompile.errorLine} 行]`}
      </span>
      <button type="button" onClick={() => onOpenDslIde?.(rule.id, draft)}>[打开 DSL IDE]</button>
    </div>}
    <button className="apply-button" onClick={apply}>[应用规则 / Ctrl+Enter]</button>
    {rule.language === 'dsl' && <div className="compiled-preview">
      <div className="button-group">
        <button aria-expanded={preview === 'js'} aria-controls={previewId}
          onClick={() => setPreview(preview === 'js' ? null : 'js')}>[查看编译 JS]</button>
        <button aria-expanded={preview === 'wgsl'} aria-controls={previewId}
          onClick={() => setPreview(preview === 'wgsl' ? null : 'wgsl')}>[查看 WGSL]</button>
      </div>
      {compiled && <section id={previewId} aria-label={preview === 'wgsl' ? 'WGSL 预览' : '编译 JS 预览'}>
        <div className="hint">{preview === 'wgsl' ? '当前草稿 WebGPU WGSL 计算着色器' : '当前草稿编译结果'} / 仅供查看 / 不应用规则</div>
        {compiled.ok ? <pre tabIndex={0}>{preview === 'wgsl' ? compiled.transpiledWgsl : compiled.transpiledJs}</pre>
          : <pre tabIndex={0} className="diagnostic" role="alert">{compiled.error}</pre>}
      </section>}
    </div>}
    {diagnostic && <div className="diagnostic" role="alert">{diagnostic}</div>}
    {specs.length > 0 && <section className="parameters" aria-label="实时规则参数">
      <div className="section-label">实时参数滑块 / 免重编译热调</div>
      {specs.map(param => {
        const value = rule.paramValues[param.key] ?? param.defaultValue;
        return <div className="parameter" key={param.key}>
          <label htmlFor={`${rule.id}-${param.key}`}>[{param.key}]</label><output>{formatValue(value)}</output>
          <button aria-label={`恢复 ${param.key} 默认值`} onClick={() => onUpdateParams(rule.id, { [param.key]: param.defaultValue })}>[默认]</button>
          {param.comment && <div className="param-comment">{param.comment}</div>}
          <input id={`${rule.id}-${param.key}`} type="range" min={param.min} max={param.max} step={param.step} value={value}
            onChange={event => onUpdateParams(rule.id, { [param.key]: Number(event.target.value) })} />
        </div>;
      })}
    </section>}
  </article>;
}

export function RuleWorkbench(props: RuleWorkbenchProps) {
  const [showApi, setShowApi] = useState(false);
  const [apiLanguage, setApiLanguage] = useState<RuleLanguage>('js');
  return <aside className="workbench" aria-label="规则工作台">
    <div className="workbench-header"><h2>[规则栈]</h2><span className="muted">{props.rules.length} 条规则</span>
      <button onClick={() => props.onAddRule('motion')}>[+ 新增运动规则]</button>
      <button onClick={() => props.onAddRule('color')}>[+ 新增颜色规则]</button>
      <button aria-expanded={showApi} aria-controls="api-reference" onClick={() => setShowApi(value => !value)}>[接口速查]</button></div>
    {showApi && <section className="api-reference" id="api-reference" aria-label="粒子规则接口">
      <div className="button-group" role="tablist" aria-label="接口语言">
        <button role="tab" id="api-js-tab" aria-selected={apiLanguage === 'js'} aria-controls="api-content" onClick={() => setApiLanguage('js')}>[JS 接口]</button>
        <button role="tab" id="api-dsl-tab" aria-selected={apiLanguage === 'dsl'} aria-controls="api-content" onClick={() => setApiLanguage('dsl')}>[DSL 语法]</button>
      </div>
      <div id="api-content" role="tabpanel" aria-labelledby={apiLanguage === 'js' ? 'api-js-tab' : 'api-dsl-tab'}>
      <h3>{apiLanguage === 'js' ? '[JS 规则接口]' : '[DSL 语法]'} 只读快照输入 / 同步累加输出 | 代码保持纯英文免切输入法</h3>
      <pre>{apiLanguage === 'js' ? API_EXAMPLES : DSL_API_EXAMPLES}</pre>
      <div className="hint">统一 Y 轴向上 / 2D 自动锁定 Z = 0 / 分组掩码 G0=1 G1=2 G2=4 G3=8 G4=16 G5=32 G6=64 G7=128</div>
      <dl>{(apiLanguage === 'js' ? PARTICLE_COMPLETIONS : DSL_COMPLETIONS).map(item => <div key={item.label}><dt>{item.label}</dt><dd>{item.detail}</dd></div>)}</dl>
      </div>
    </section>}
    <section className="selection-helper" aria-label="粒子选择工具">
      <output>当前已选子集: {props.selectedCount}</output>
      <div className="control-row"><button onClick={props.onRandomSelection}>[随机抽选 15%]</button>
        <button onClick={props.onClearSelection}>[清空选择]</button></div>
    </section>
    {props.diagnostics.$worker && <div className="diagnostic worker-diagnostic" role="alert">{props.diagnostics.$worker}</div>}
    <div className="rule-list">
      {props.rules.length === 0 && <div className="empty-state">[暂无规则] 粒子作自由惯性运动 / 点击上方新增规则开始实验</div>}
      {props.rules.map(rule => <RuleCard key={rule.id} rule={rule} count={props.count} groups={props.groups ?? DEFAULT_GROUPS} diagnostic={props.diagnostics[rule.id]}
        specs={props.paramSpecs[rule.id] ?? []} onOpenDslIde={props.onOpenDslIde} onChangeRule={props.onChangeRule} onDeleteRule={props.onDeleteRule} onUpdateParams={props.onUpdateParams} />)}
    </div>
  </aside>;
}
