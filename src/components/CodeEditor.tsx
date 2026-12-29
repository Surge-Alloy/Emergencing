import { useEffect, useRef } from 'react';
import { Decoration, EditorView, ViewPlugin, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { Compartment, EditorSelection, EditorState, Prec, Transaction, type Range } from '@codemirror/state';
import { basicSetup } from 'codemirror';
import { javascript } from '@codemirror/lang-javascript';
import { oneDark } from '@codemirror/theme-one-dark';
import { autocompletion } from '@codemirror/autocomplete';
import type { Completion, CompletionContext } from '@codemirror/autocomplete';
import { stripRuleComments } from '../rules/sourceValidation';
import type { DslType } from '../rules/dslCompiler';
import type { RuleLanguage } from '../engine/types';

export interface CodeEditorProps {
  value: string;
  onChange: (next: string) => void;
  onApply: () => void;
  height?: number;
  language?: RuleLanguage;
  errorLine?: number;
  editorRef?: React.MutableRefObject<EditorView | null>;
}
const properties = (prefix: string, names: string[], detail: string): Completion[] =>
  names.map(name => ({ label: `${prefix}.${name}`, type: 'property', detail }));
const methods = (prefix: string, entries: Record<string, string>): Completion[] =>
  Object.entries(entries).map(([name, detail]) => ({ label: `${prefix}.${name}`, type: 'function', detail }));

export const PARTICLE_COMPLETIONS: Completion[] = [
  ...properties('p', ['x', 'y', 'z', 'vx', 'vy', 'vz', 'pos', 'vel', 'speed', 'mass', 'group', 'selected', 'id'], '只读粒子快照属性'),
  ...methods('p', {
    setColor: '设置归一化或自动识别 RGB 颜色 (r, g, b)', setRgb: '设置 RGB 颜色 (r, g, b)',
    setHsl: '设置 HSL 色相颜色 (h, s, l)', setScale: '设置显示倍率 (0.08..3)',
    addForce: '施加力 (fx, fy, fz = 0)', addForceVec: '施加向量力 (vec, scale = 1)',
    addAccel: '施加加速度 (ax, ay, az = 0)', addAccelVec: '施加向量加速度 (vec, scale = 1)',
    addVel: '叠加速度改变量 (vx, vy, vz = 0)',
    steerToward: '趋向目标坐标 (target, gain = 1, maxAccel = 80)', steerVelocity: '对齐目标速度 (velocity, gain = 1, maxAccel = 80)',
    repelFrom: '远离目标排斥 (target, strength = 50, minDist = 2)', damp: '速度阻尼衰减 (rate)',
    getMem: '读取持久槽位 (0..3)', setMem: '写入持久槽位 (slot, value)',
  }),
  ...methods('ctx', {
    nearest: '查找最近 k 个邻居 (k, maxRadius = 120, mask = 255)', within: '查找半径内邻居 (radius, maxCount = 48, mask = 255)',
    groupCenter: '指定分组质心 (groupId)',
    vec: '分配临时三维向量 (x, y, z = 0)', rand: '确定性随机数 [0, 1)',
  }),
  ...properties('ctx', ['dt', 'time', 'tick', 'dim', 'count', 'bounds', 'center', 'meanVel', 'gridPitch', 'G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'ALL'], '全局环境只读属性'),
  ...properties('nb', ['count'], '当前匹配邻居数'),
  ...methods('nb', {
    mem: '读取邻居记忆 (i, slot = 0)',
    meanPos: '邻居位置均值 / 支持环面最小镜像', meanVel: '邻居速度均值',
    separationVec: '近距分离排斥向量 (comfortDist = 12)', dist: '邻居距离 (i)', group: '邻居分组编号 (i)',
    dirTo: '指向邻居的单位向量 (i)', id: '邻居粒子 ID (i)',
    x: '邻居 X 坐标 (i)', y: '邻居 Y 坐标 (i)', z: '邻居 Z 坐标 (i)',
    vx: '邻居 X 轴速度 (i)', vy: '邻居 Y 轴速度 (i)', vz: '邻居 Z 轴速度 (i)',
  }),
  { label: 'param', type: 'function', detail: '注册实时参数滑块', apply: "param('gain', 1.0, 0, 10, 0.1)" },
];

export function particleCompletions(context: CompletionContext) {
  const word = context.matchBefore(/(?:p|ctx|nb)\.\w*|\w+/);
  if ((!word || word.from === word.to) && !context.explicit) return null;
  return { from: word?.from ?? context.pos, options: PARTICLE_COMPLETIONS, validFor: /^(?:(?:p|ctx|nb)\.)?\w*$/ };
}

const dslKeywords = new Set('param let if else for in and or not break continue true false'.split(' '));
const dslBuiltins = new Set('accel force vel_delta color scale mem pos vel center mean_vel bounds dt time tick dim count pitch speed mass group selected id half_w half_h half_d G0 G1 G2 G3 G4 G5 G6 G7 ALL'.split(' '));
const dslFunctions = new Set('nearest within steer align repel damp vec rgb color01 hsl len len_sq dist norm limit dot cross lerp clamp smoothstep group_center rand abs sqrt sin cos tan atan2 min max floor ceil round pow exp hypot'.split(' '));

// Scan from the document start so block comments remain correct after scrolling
function dslTokens(source: string) {
  return source.matchAll(/#[^\r\n]*|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|(?:\d+(?:\.(?!\.)\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[A-Za-z_]\w*|\.\.|[\[\]:]/g);
}
function isDslComment(token: string) { return token.startsWith('#') || token.startsWith('//') || token.startsWith('/*'); }
function highlightDsl(view: EditorView): DecorationSet {
  const marks: Range<Decoration>[] = [];
  const source = view.state.doc.toString();
  const end = view.visibleRanges.at(-1)?.to ?? 0;
  for (const token of dslTokens(source)) {
    const from = token.index, to = from + token[0].length;
    if (from >= end) break;
    const text = token[0];
    const kind = isDslComment(text) ? 'comment' : dslKeywords.has(text) ? 'keyword' :
      dslBuiltins.has(text) ? 'builtin' : dslFunctions.has(text) ? 'fn' : /^[\d.\[\]:]/.test(text) ? 'number' : null;
    if (!kind) continue;
    for (const range of view.visibleRanges) {
      if (from < range.to && to > range.from) {
        marks.push(Decoration.mark({ class: `cm-dsl-${kind}` }).range(Math.max(from, range.from), Math.min(to, range.to)));
      }
    }
  }
  return Decoration.set(marks, true);
}
export const dslHighlighting = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = highlightDsl(view); }
  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged) this.decorations = highlightDsl(update.view);
  }
}, { decorations: plugin => plugin.decorations });

export const DSL_COMPLETIONS: Completion[] = [
  { label: 'param', type: 'keyword', detail: '声明实时参数与范围步长', apply: 'param gain = 1.2 [0 .. 5 : 0.05]' },
  { label: 'let', type: 'keyword', detail: '声明局部标量或向量', apply: 'let nb = nearest(8, 90)' },
  { label: 'for n in nb', type: 'keyword', detail: '同步遍历邻居快照', apply: 'for n in nb {\n  \n}' },
  ...Object.entries({
    nearest: '查询最近邻居 (k, radius = 120, mask = ALL)', within: '查询半径邻居 (radius, max_count = 48, mask = ALL)',
    steer: '趋向目标位置 (target, gain = 1, max_accel = 80)', align: '对齐目标速度 (velocity, gain = 1, max_accel = 80)',
    repel: '远离目标排斥 (target, strength = 50, min_dist = 2)', damp: '添加速度阻尼 (rate)',
    accel: '累加加速度向量', force: '累加按质量换算的力', vel_delta: '累加速度增量',
    color: '写入 RGB 或 HSL 显示颜色', scale: '设置显示倍率 / 范围 0.08 到 3', 'mem[0]': '读写同步持久记忆 / 槽位 0 到 3',
    pos: '只读位置向量', vel: '只读速度向量', speed: '只读速率', mass: '只读质量', group: '分组编号 0 到 7',
    selected: '是否已选中', id: '只读粒子 ID', center: '全局质心向量', mean_vel: '全局平均速度向量', group_center: '查询分组质心 (group_id)',
    bounds: '边界半尺寸向量', pitch: '网格格距', dt: '固定积分步长', time: '累计仿真时间', tick: '当前步数', dim: '当前维度 2 或 3', count: '粒子总数',
    half_w: '横向边界半尺寸', half_h: '纵向边界半尺寸', half_d: '深度边界半尺寸',
    vec: '构造向量 (x, y, z = 0)', rgb: '构造 0 到 255 的 RGB 颜色', color01: '构造归一化 RGB 颜色', hsl: '构造 HSL 颜色 / 色相单位为度',
    dist: '两向量间距离', len: '向量长度', len_sq: '向量长度平方', norm: '向量归一化', limit: '限制向量长度 (v, max_len)',
    dot: '向量点积', cross: '向量叉积', lerp: '标量或向量线性插值', clamp: '数值钳制 (value, min, max)',
    smoothstep: '平滑插值 (edge0, edge1, value)', rand: '确定性随机数 / 范围 [0, 1)',
    abs: '绝对值', sqrt: '非负平方根', sin: '正弦 / 弧度', cos: '余弦 / 弧度', tan: '正切 / 弧度', atan2: '双参数反正切 (y, x)',
    min: '两数最小值', max: '两数最大值', floor: '向下取整', ceil: '向上取整', round: '四舍五入', pow: '幂运算', exp: '自然指数', hypot: '二至三分量长度',
  }).map(([label, detail]) => ({ label, detail, type: dslFunctions.has(label) ? 'function' : 'variable' })),
  ...['x', 'y', 'z', 'vx', 'vy', 'vz'].map(label => ({ label, type: 'variable', detail: label.length === 1 ? '位置分量' : '速度分量' })),
  ...Array.from({ length: 8 }, (_, i) => ({ label: `G${i}`, type: 'constant', detail: `G${i} 分组位掩码` })),
  { label: 'ALL', type: 'constant', detail: '全部分组位掩码 255' },
  ...properties('nb', ['count', 'mean_pos', 'mean_vel', 'separation'], '邻居集数量 / 均值向量 / 分离向量'),
  ...properties('n', ['dist', 'dir', 'pos', 'vel', 'offset', 'group', 'id', 'mem[0]'], '当前邻居只读快照 / 记忆槽位 0 到 3'),
];

const vectorNames = new Set(['pos', 'vel', 'center', 'mean_vel', 'bounds']);

function inferLocalType(rhs: string): DslType {
  if (/^(within|nearest)\s*\(/.test(rhs)) return 'neighbors';
  if (/^(rgb|hsl|color01)\s*\(/.test(rhs)) return 'color';
  if (/\.(x|y|z|len|len_sq|count|dist|group|id)$/.test(rhs)) return 'num';
  if (vectorNames.has(rhs) || /^(vec|norm|limit|cross|group_center)\s*\(/.test(rhs) ||
    /^\w+\.(mean_pos|mean_vel|separation|dir|offset|pos|vel|norm)\b/.test(rhs)) return 'vec3';
  return 'num';
}

// Infer from incomplete statements as well as complete ones, without compiling the draft
function localSymbols(source: string) {
  const scopes = [new Map<string, Completion>()];
  let loop: Completion | undefined;
  for (const part of stripRuleComments(source, 'dsl').split(/([{}])|[;\r\n]/)) {
    const statement = part?.trim();
    if (!statement) continue;
    if (statement === '{') {
      const scope = new Map<string, Completion>();
      if (loop) scope.set(loop.label, loop);
      scopes.push(scope);
      loop = undefined;
    } else if (statement === '}') {
      if (scopes.length > 1) scopes.pop();
    } else {
      const decl = statement.match(/^(param|let|for)\s+([a-zA-Z_]\w*)\s*(?:=|in\b)?\s*(.*)$/);
      if (!decl) continue;
      const [, keyword, label, rhs] = decl;
      if (keyword === 'for') {
        loop = { label, type: /\.\./.test(rhs) ? 'num' : 'neighbor', detail: '当前循环变量' };
      } else {
        const param = keyword === 'param';
        scopes.at(-1)!.set(label, { label, type: param ? 'num' : inferLocalType(rhs),
          detail: param ? '当前规则实时参数' : '当前规则局部变量' });
      }
    }
  }
  const locals = new Map(scopes.flatMap(scope => [...scope]));
  if (loop) locals.set(loop.label, loop);
  return locals;
}

function memberOptions(member: string, local?: Completion) {
  if (['accel', 'force', 'vel_delta'].includes(member)) return properties(member, ['x', 'y', 'z'], '输出向量分量');
  if (vectorNames.has(member) || local?.type === 'vec3') {
    return properties(member, ['x', 'y', 'z', 'len', 'len_sq', 'norm'], '向量分量 / 长度 / 长度平方 / 单位向量');
  }
  const prefix = local ? local.type === 'neighbors' ? 'nb' : local.type === 'neighbor' ? 'n' : null : member;
  if (prefix !== 'nb' && prefix !== 'n') return [];
  return DSL_COMPLETIONS.filter(item => item.label.split(/[.]/)[0] === prefix)
    .map(item => ({ ...item, label: member + item.label.slice(prefix.length) }));
}

export function dslCompletions(context: CompletionContext) {
  const source = context.state.doc.toString();
  for (const token of dslTokens(source)) {
    if (token.index >= context.pos) break;
    if (isDslComment(token[0]) && token.index + token[0].length >= context.pos &&
      !(token[0].startsWith('/*') && token[0].endsWith('*/') && token.index + token[0].length === context.pos)) return null;
  }
  const word = context.matchBefore(/(?:[A-Za-z_]\w*\.)?\w*(?:\[\d*\]?)?/);
  if ((!word || word.from === word.to) && !context.explicit) return null;
  const member = word?.text.match(/^([A-Za-z_]\w*)\./)?.[1];
  const locals = localSymbols(source.slice(0, word?.from ?? context.pos));
  const options = member ? memberOptions(member, locals.get(member)) :
    [...new Map([...DSL_COMPLETIONS.filter(item => !/[.]/.test(item.label)), ...locals.values()].map(item => [item.label, item])).values()];
  if (!options.length) return null;
  // A newly typed dot must re-query the member instead of filtering the top-level list
  const validFor = member ? /^[A-Za-z_]\w*\.\w*(?:\[\d*\]?)?$/ : /^\w*(?:\[\d*\]?)?$/;
  return { from: word?.from ?? context.pos, options, validFor };
}

export function ruleLanguageExtensions(language: RuleLanguage) {
  return language === 'dsl' ? [dslHighlighting, autocompletion({ override: [dslCompletions] })] :
    [javascript(), autocompletion({ override: [particleCompletions] })];
}

export function applyRuleKeymap(onApply: () => void) {
  return Prec.highest(keymap.of([{ key: 'Mod-Enter', run: () => { onApply(); return true; } }]));
}

export function syncEditorValue(view: EditorView, value: string): void {
  if (value === view.state.doc.toString()) return;
  const selection = EditorSelection.create(view.state.selection.ranges.map(range =>
    EditorSelection.range(Math.min(range.anchor, value.length), Math.min(range.head, value.length))), view.state.selection.mainIndex);
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value }, selection,
    annotations: Transaction.addToHistory.of(false) });
}

export function CodeEditor({ value, onChange, onApply, height = 220, language = 'js', errorLine, editorRef }: CodeEditorProps) {
  const errorCompartment = useRef(new Compartment());
  const languageCompartment = useRef(new Compartment());
  const languageRef = useRef(language);
  languageRef.current = language;
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const callbacks = useRef({ onChange, onApply });
  const valueRef = useRef(value);
  valueRef.current = value;
  const syncing = useRef(false);
  callbacks.current = { onChange, onApply };

  useEffect(() => {
    const parent = host.current;
    if (!parent) return;
    parent.replaceChildren();
    const view = new EditorView({
      parent, doc: valueRef.current,
      extensions: [basicSetup, errorCompartment.current.of([]), languageCompartment.current.of(ruleLanguageExtensions(languageRef.current)), oneDark,
        EditorState.phrases.of({
          'Completions': '代码补全', 'Find': '查找', 'Replace': '替换', 'next': '下一个', 'previous': '上一个',
          'all': '全部匹配', 'match case': '区分大小写', 'regexp': '正则表达式', 'by word': '完整单词',
          'replace': '替换', 'replace all': '全部替换', 'close': '关闭', 'Go to line': '跳转到行', 'go': '跳转',
          'current match': '当前匹配', 'on line': '所在行', 'replaced match on line $': '已替换第 $ 行匹配项',
          'replaced $ matches': '已替换 $ 处匹配项', 'Selection deleted': '已删除选区',
          'Control character': '控制字符', 'Diagnostics': '诊断信息', 'No diagnostics': '无诊断信息',
          'Fold line': '折叠代码行', 'Unfold line': '展开代码行', 'to': '至', 'folded code': '已折叠代码',
          'unfold': '展开代码', 'Folded lines': '已折叠行', 'Unfolded lines': '已展开行',
        }),
        applyRuleKeymap(() => callbacks.current.onApply()),
        EditorView.updateListener.of(update => {
          if (update.docChanged && !syncing.current) callbacks.current.onChange(update.state.doc.toString());
        }),
        EditorView.contentAttributes.of({ 'aria-label': '粒子规则源代码', spellcheck: 'false' }),
        EditorView.theme({ '&': { height: '100%', fontSize: '12px' },
          '.cm-scroller': { overflow: 'auto', fontFamily: 'JetBrains Mono, Consolas, monospace' } }),
      ],
    });
    editor.current = view;
    return () => { editor.current = null; view.destroy(); };
  }, []);

  useEffect(() => {
    const view = editor.current;
    if (!view || value === view.state.doc.toString()) return;
    syncing.current = true;
    try {
      syncEditorValue(view, value);
    } finally { syncing.current = false; }
  }, [value]);

  useEffect(() => {
    editor.current?.dispatch({ effects: languageCompartment.current.reconfigure(ruleLanguageExtensions(language)) });
  }, [language]);

  useEffect(() => {
    if (!editorRef) return;
    editorRef.current = editor.current;
    return () => { editorRef.current = null; };
  }, [editorRef]);

  useEffect(() => {
    const marker = errorLine === undefined ? [] : EditorView.decorations.compute(['doc'], state => {
      const line = state.doc.line(Math.max(1, Math.min(errorLine, state.doc.lines)));
      return Decoration.set([Decoration.line({ class: 'cm-dsl-error-line' }).range(line.from)]);
    });
    editor.current?.dispatch({ effects: errorCompartment.current.reconfigure(marker) });
  }, [errorLine]);

  return <div className="code-editor" ref={host} style={{ height }} />;
}
