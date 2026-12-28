import { useEffect, useRef } from 'react';
import { EditorView, keymap } from '@codemirror/view';
import { EditorSelection, EditorState, Prec, Transaction } from '@codemirror/state';
import { basicSetup } from 'codemirror';
import { javascript } from '@codemirror/lang-javascript';
import { oneDark } from '@codemirror/theme-one-dark';
import { autocompletion } from '@codemirror/autocomplete';
import type { Completion, CompletionContext } from '@codemirror/autocomplete';

export interface CodeEditorProps {
  value: string;
  onChange: (next: string) => void;
  onApply: () => void;
  height?: number;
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

export function CodeEditor({ value, onChange, onApply, height = 220 }: CodeEditorProps) {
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
      extensions: [basicSetup, javascript(), oneDark,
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
        autocompletion({ override: [particleCompletions] }),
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

  return <div className="code-editor" ref={host} style={{ height }} />;
}
