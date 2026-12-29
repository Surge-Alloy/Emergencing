import { useMemo, useRef, useState } from 'react';
import { startCompletion } from '@codemirror/autocomplete';
import { EditorView } from '@codemirror/view';
import type { RuleKind, RuleSpec } from '../engine/types';
import { DslRuleCompiler } from '../rules/dslCompiler';
import type { DslDraft } from '../rules/dslExamples';
import { newRuleId, sanitizeRuleName } from '../workspace';
import { CodeEditor, DSL_COMPLETIONS } from './CodeEditor';
import { DslDialog } from './DslDialog';
import { DslGuideModal } from './DslGuideModal';
import { NEW_DSL_COLOR_RULE_CODE, NEW_DSL_RULE_CODE } from './RuleWorkbench';

export interface IdeTarget {
  ruleId?: string;
  draftCode?: string;
  example?: DslDraft;
}

interface DslIdeModalProps extends IdeTarget {
  rules: RuleSpec[];
  onClose: () => void;
  onApply: (id: string, draft: DslDraft) => void;
}

const snippets = [
  ['param 参数', 'param strength = 1.5 [0 .. 5 : 0.1] # 作用强度'],
  ['within 邻域', 'let close = within(24, 32, ALL) # 半径内的邻居'],
  ['nearest 最近邻', 'let nearby = nearest(8, 90, ALL) # 最近八个邻居'],
  ['for 邻居循环', 'for item in within(24) {\n  accel -= item.dir # 近距离分离\n}'],
  ['hsl 着色', 'color = hsl(200 + speed, 0.8, 0.6) # 速率控制色相'],
];
const tabs = ['WGSL 计算着色器', 'JS 编译代码', '符号补全表'] as const;

function starter(kind: RuleKind): DslDraft {
  return kind === 'color' ? { name: '自定义颜色规则', kind, code: NEW_DSL_COLOR_RULE_CODE }
    : { name: '自定义运动规则', kind, code: NEW_DSL_RULE_CODE };
}

export function DslIdeModal({ rules, ruleId, draftCode, example, onClose, onApply }: DslIdeModalProps) {
  const editor = useRef<EditorView | null>(null);
  const targets = rules.filter(rule => rule.language === 'dsl');
  const [id, setId] = useState(() => example ? newRuleId() : ruleId ?? targets[0]?.id ?? newRuleId());
  const target = targets.find(rule => rule.id === id);
  // Keep each target's uncommitted edits when navigating the selector or opening an example
  const [drafts, setDrafts] = useState(() => new Map<string, DslDraft>([[id, example ?? (target
    ? { name: target.name, kind: target.kind ?? 'motion', code: draftCode ?? target.code }
    : starter('motion'))]]));
  const draft = drafts.get(id)!;
  const dirty = !target || target.code !== draft.code || target.name !== draft.name || (target.kind ?? 'motion') !== draft.kind;
  const [tab, setTab] = useState<typeof tabs[number]>(tabs[0]);
  const [query, setQuery] = useState('');
  const [guide, setGuide] = useState(false);
  const [checks, setChecks] = useState(0);
  const result = useMemo(() => new DslRuleCompiler().compile(draft.code), [draft.code, checks]);
  const errorLine = result.ok ? undefined : result.errorLine ?? 1;
  const status = result.ok ? '[编译通过]' : `[编译未通过 / 第 ${errorLine} 行]`;

  function select(nextId: string, nextDraft?: DslDraft) {
    const rule = targets.find(item => item.id === nextId);
    if (nextDraft) setDrafts(prev => new Map(prev).set(nextId, nextDraft));
    else if (rule && !drafts.has(nextId)) {
      setDrafts(prev => new Map(prev).set(nextId, { name: rule.name, kind: rule.kind ?? 'motion', code: rule.code }));
    }
    setId(nextId);
  }
  function change(patch: Partial<DslDraft>) {
    setDrafts(prev => new Map(prev).set(id, { ...prev.get(id)!, ...patch }));
  }
  function jump() {
    const view = editor.current;
    if (!view || !errorLine) return;
    const anchor = view.state.doc.line(Math.min(errorLine, view.state.doc.lines)).from;
    view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'center' }) });
    view.focus();
  }
  function apply() {
    if (!result.ok) { jump(); return; }
    onApply(id, draft);
  }
  function insert(text: string, statement = false) {
    const view = editor.current;
    if (!view) return;
    const { doc, selection } = view.state;
    const { from, to } = selection.main;
    const prefix = statement && doc.lineAt(from).from < from ? '\n' : '';
    const suffix = statement ? '\n' : '';
    const insert = prefix + text + suffix;
    view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, scrollIntoView: true });
    view.focus();
  }

  if (guide) return <DslGuideModal onClose={() => setGuide(false)}
    onOpenExample={next => { select(newRuleId(), next); setGuide(false); }} />;

  return <DslDialog className="dsl-ide" label="EmergenceDSL 网页 IDE" onClose={onClose}>
    <header className="dsl-heading">
      <h2>[EmergenceDSL 网页 IDE]</h2>
      <button type="button" onClick={() => setGuide(true)}>[打开使用指南]</button>
      <button type="button" onClick={onClose}>[关闭 IDE]</button>
    </header>
    <div className="control-row ide-controls">
      <select aria-label="IDE 目标规则" value={id} onChange={event => select(event.target.value)}>
        {targets.map(rule => <option key={rule.id} value={rule.id}>{rule.name}</option>)}
        {[...drafts].filter(([key]) => !targets.some(rule => rule.id === key)).map(([key, item]) =>
          <option key={key} value={key}>[草稿] {item.name}</option>)}
      </select>
      <button type="button" onClick={() => select(newRuleId(), starter('motion'))}>[+ 新建运动 DSL]</button>
      <button type="button" onClick={() => select(newRuleId(), starter('color'))}>[+ 新建颜色 DSL]</button>
      <input type="text" aria-label="IDE 规则名称" value={draft.name} maxLength={100}
        onChange={event => change({ name: sanitizeRuleName(event.target.value) })} />
      <div className="button-group">
        {(['motion', 'color'] as const).map(kind => <button type="button" key={kind} aria-pressed={draft.kind === kind}
          onClick={() => change({ kind })}>{kind === 'motion' ? '[运动规则]' : '[颜色规则]'}</button>)}
      </div>
    </div>
    <div className="control-row ide-actions">
      <button type="button" onClick={() => {
        const view = editor.current;
        if (view) { view.focus(); startCompletion(view); }
      }}>[触发代码补全]</button>
      <button type="button" onClick={() => setChecks(value => value + 1)}>[编译检查]</button>
      <button type="button" className="primary" disabled={!result.ok} onClick={apply}>[应用到当前场景 / Ctrl+Enter]</button>
    </div>
    <div className="ide-workspace">
      <div className="ide-source">
        <div className="control-row">
          {snippets.map(([label, code]) => <button type="button" key={label} onClick={() => insert(code, true)}>[+ {label}]</button>)}
        </div>
        <CodeEditor key={id} value={draft.code} onChange={code => change({ code })} onApply={apply}
          language="dsl" height={400} editorRef={editor} errorLine={errorLine} />
        <footer>{draft.code.split(/\r\n?|\n/).length} 行 | {dirty ? '[草稿未应用]' : '[已同步至场景]'} | Ctrl+Space 代码补全 | Ctrl+Enter 应用规则</footer>
      </div>
      <div className="ide-inspector">
        <section className="dsl-panel" aria-label="编译通过检查">
          <h3 role="status" aria-live="polite" className={result.ok ? 'compile-ok' : 'compile-error'}>
            <span key={checks}>{status}</span>
          </h3>
          {result.ok ? <p>语法解析 / 静态类型检查 / CPU 沙箱预检 / WebGPU WGSL 生成全部通过</p> :
            <><p className="compile-error">{result.error}</p>
              <button type="button" onClick={jump}>[跳转到第 {errorLine} 行]</button></>}
        </section>
        <section className="dsl-panel" aria-label="已解析热调参数">
          <h3>[已解析热调参数]</h3>
          {result.params.length ? <table><tbody>{result.params.map(param => <tr key={param.key}>
            <th scope="row">[{param.key}]</th>
            <td>{`${param.defaultValue} [${param.min} .. ${param.max} : ${param.step}]`}</td>
            <td>{param.comment ?? '未添加注释 / 可在行尾写 # 注释'}</td>
          </tr>)}</tbody></table> : <p>暂无可调参数</p>}
        </section>
        <section className="dsl-panel">
          <div className="control-row" role="tablist" aria-label="目标代码与符号">
            {tabs.map(label => <button type="button" role="tab" key={label} aria-selected={tab === label}
              aria-controls="ide-output" onClick={() => setTab(label)}>[{label}]</button>)}
          </div>
          <div id="ide-output" role="tabpanel" aria-label={tab}>
            {tab === tabs[2] ? <>
              <input type="text" aria-label="搜索 DSL 符号" placeholder="筛选符号 / 点击插入" value={query}
                onChange={event => setQuery(event.target.value)} />
              <div className="ide-symbols">
                {DSL_COMPLETIONS.filter(item => (item.label + ' ' + item.detail).toLowerCase().includes(query.trim().toLowerCase()))
                  .map(item => <button type="button" key={item.label} onClick={() => insert(typeof item.apply === 'string' ? item.apply : item.label)}>
                    <code>{item.label}</code> {item.detail}
                  </button>)}
              </div>
            </> : <pre tabIndex={0}>{result.ok ? tab === tabs[0] ? result.transpiledWgsl : result.transpiledJs : result.error}</pre>}
          </div>
        </section>
      </div>
    </div>
  </DslDialog>;
}
