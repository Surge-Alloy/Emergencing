import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, StrictMode, useState } from 'react';
import { createRequire } from 'node:module';
import { createRoot } from 'react-dom/client';
import * as THREE from 'three';
import { TopBar } from '../src/components/TopBar';
import { SimulationWorld } from '../src/engine/world';
import { ViewportCanvas } from '../src/components/ViewportCanvas';
import { renderToStaticMarkup } from 'react-dom/server';
import { CompletionContext } from '@codemirror/autocomplete';
import { EditorSelection, EditorState, Transaction } from '@codemirror/state';
import type { TransactionSpec } from '@codemirror/state';
import { EditorView, keymap, type ViewUpdate } from '@codemirror/view';
import { undo, undoDepth } from '@codemirror/commands';
import App from '../src/App';
import { ErrorBoundary, installWindowFaultHandlers, sanitizeFaultText } from '../src/components/ErrorBoundary';
import { CodeEditor, dslCompletions, DSL_COMPLETIONS, dslHighlighting, applyRuleKeymap, PARTICLE_COMPLETIONS, particleCompletions, syncEditorValue } from '../src/components/CodeEditor';
import { API_EXAMPLES, DSL_API_EXAMPLES, GROUP_COLORS, NEW_RULE_CODE, NEW_COLOR_RULE_CODE, NEW_DSL_RULE_CODE, NEW_DSL_COLOR_RULE_CODE } from '../src/components/RuleWorkbench';
import { SampleHistory, MetricsPanel } from '../src/components/MetricsPanel';
import { RuleWorkbench } from '../src/components/RuleWorkbench';
import { defaultWorkspace, parseWorkspace, randomSubset, readWorkspace, sanitizeRuleName, WORKSPACE_KEY } from '../src/workspace';
import { MAX_PARTICLES, type RuleLanguage, type RuleSpec } from '../src/engine/types';
import { DslRuleCompiler } from '../src/rules/dslCompiler';
import { JsRuleCompiler } from '../src/rules/jsCompiler';
import { PRESETS } from '../src/presets/presets';
import { ParticleStore } from '../src/engine/particleStore';
import { encodeInstanceColors } from '../src/engine/metrics';

vi.mock('three', async importOriginal => ({
  ...await importOriginal<typeof import('three')>(), WebGLRenderer: vi.fn(),
}));

// Keep this suite in the node environment and opt into a DOM only for mount tests
const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis };
};
function faultTestDom() {
  const dom = new JSDOM('<div id="root"></div>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return { window: dom.window, container: dom.window.document.getElementById('root')! };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
describe('editor API and shortcuts', () => {
  it('keeps completion tokens ASCII and localizes all API descriptions', () => {
    const expected = {
      p: 'x y z vx vy vz pos vel speed mass group selected id addForce addForceVec addAccel addAccelVec addVel steerToward steerVelocity repelFrom damp getMem setMem',
      ctx: 'nearest within vec rand dt time tick dim count bounds G0 G1 G2 G3 ALL',
      nb: 'count meanPos meanVel separationVec dist group dirTo id x y z vx vy vz',
    };
    const labels = PARTICLE_COMPLETIONS.map(item => item.label);
    for (const [prefix, names] of Object.entries(expected)) {
      for (const name of names.split(' ')) expect(labels).toContain(`${prefix}.${name}`);
    }
    expect(labels).toContain('param');
    expect(new Set(labels).size).toBe(labels.length);
    for (const completion of PARTICLE_COMPLETIONS) {
      for (const text of [completion.label, typeof completion.apply === 'string' ? completion.apply : '']) {
        expect(text).toMatch(/^[\x00-\x7F]*$/);
        expect(text).not.toMatch(/\.\s*$/);
      }
    }
    for (const completion of PARTICLE_COMPLETIONS) {
      expect(completion.detail).toMatch(/[\u4e00-\u9fff]/u);
      expect(completion.detail).not.toMatch(/[\u00B7\u2022\u2219\u30FB\u2027\u3002]|\.\s*$/u);
    }
    expect(PARTICLE_COMPLETIONS.find(item => item.label === 'param')!.apply).toBe("param('gain', 1.0, 0, 10, 0.1)");
  });

  it.each(['p.', 'ctx.', 'nb.', 'const nb = ctx.nea', 'par'])('replaces the complete API token in %s', doc => {
    const context = new CompletionContext(EditorState.create({ doc }), doc.length, false);
    const result = particleCompletions(context)!;
    expect(result).not.toBeNull();
    expect(result.from).toBe(doc.lastIndexOf(' ') + 1);
    expect(result.options).toBe(PARTICLE_COMPLETIONS);
    expect(result.validFor.test(doc.slice(result.from))).toBe(true);
  });

  it('returns no automatic completion for an empty token', () => {
    expect(particleCompletions(new CompletionContext(EditorState.create({ doc: ' ' }), 1, false))).toBeNull();
  });

  it('offers the API on explicit completion at an empty cursor', () => {
    const result = particleCompletions(new CompletionContext(EditorState.create(), 0, true))!;
    expect(result.from).toBe(0); expect(result.options).toBe(PARTICLE_COMPLETIONS);
  });

  it('never dispatches equal external values and preserves or clamps every cursor', () => {
    let state = EditorState.create({ doc: 'const gain = 1;',
      selection: EditorSelection.create([EditorSelection.range(2, 4), EditorSelection.cursor(15)], 1),
      extensions: [EditorState.allowMultipleSelections.of(true)] });
    const dispatch = vi.fn((spec: TransactionSpec) => {
      const transaction = state.update(spec);
      expect(transaction.annotation(Transaction.addToHistory)).toBe(false);
      state = transaction.state;
    });
    const view = { get state() { return state; }, dispatch } as unknown as EditorView;
    syncEditorValue(view, 'const gain = 1;');
    expect(dispatch).not.toHaveBeenCalled();
    expect(state.selection.main.head).toBe(15);
    syncEditorValue(view, 'const gain = 100;');
    expect(state.selection.ranges.map(range => [range.anchor, range.head])).toEqual([[2, 4], [15, 15]]);
    syncEditorValue(view, 'p.x');
    expect(state.doc.toString()).toBe('p.x');
    expect(state.selection.main.head).toBe(3);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('gives Mod-Enter highest precedence and consumes the apply event', () => {
    const apply = vi.fn();
    const other = vi.fn(() => false);
    const state = EditorState.create({ extensions: [keymap.of([{ key: 'Mod-Enter', run: other }]), applyRuleKeymap(apply)] });
    const bindings = state.facet(keymap).flat();
    const binding = bindings.find(item => item.key === 'Mod-Enter')!;
    expect(binding.run!({} as EditorView)).toBe(true);
    expect(apply).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
  });

  it.each([NEW_RULE_CODE, API_EXAMPLES])('keeps templates ASCII and executable', code => {
    expect(code).toMatch(/^[\x00-\x7F]+$/);
    const result = new JsRuleCompiler().compile(code);
    expect(result.ok).toBe(true);
    expect(result.params.find(param => param.key === 'gain')).toMatchObject({ min: 0, max: 10, step: 0.1 });
  });
});

describe('workspace restoration', () => {
  it('round trips config, rules, parameter overrides and an empty stack', () => {
    const workspace = defaultWorkspace();
    workspace.config.dim = 3;
    workspace.rules[0].paramValues.cohesion = 2.5;
    workspace.rules[0].language = 'dsl';
    expect(parseWorkspace(JSON.stringify(workspace))).toEqual(workspace);
    workspace.rules = [];
    expect(parseWorkspace(JSON.stringify(workspace))).toEqual(workspace);
  });
  it.each(['中文规则 [G0] / JS', '自定义 + buoyancy_2', 'Unicode Ω 规则', 'a'.repeat(100), ''])
    ('round trips printable localized rule names: %s', name => {
      const workspace = defaultWorkspace();
      workspace.rules[0].name = name;
      expect(parseWorkspace(JSON.stringify(workspace))?.rules[0].name).toBe(name);
    });

  it.each(['\u0000', '\n', '\r', '\t', '\u001f', '\u007f', '\u00B7', '\u2022', '\u2219', '\u30FB', '\u2027', '\u3002'])
    ('rejects disallowed saved name characters and strips them on input: %j', bad => {
      const workspace = defaultWorkspace();
      workspace.rules[0].name = `中文${bad}Rule`;
      expect(parseWorkspace(JSON.stringify(workspace))).toBeNull();
      expect(sanitizeRuleName(workspace.rules[0].name)).toBe('中文Rule');
    });

  it.each(['规则.', '规则...  ', '规则. .  ', '规则.\n', 'a'.repeat(101)])('rejects invalid name suffixes and length: %j', name => {
    const workspace = defaultWorkspace();
    workspace.rules[0].name = name;
    expect(parseWorkspace(JSON.stringify(workspace))).toBeNull();
    expect(parseWorkspace(JSON.stringify({ ...workspace, rules: [{ ...workspace.rules[0], name: sanitizeRuleName(name) }] }))).not.toBeNull();
  });

  it('preserves printable Chinese and ASCII punctuation except trailing sentence periods', () => {
    expect(sanitizeRuleName('中文 rule_1 [G0] + gain / 0.5')).toBe('中文 rule_1 [G0] + gain / 0.5');
    expect(sanitizeRuleName('a'.repeat(99) + '.extra')).toBe('a'.repeat(99));
    for (const char of Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i))) {
      expect(sanitizeRuleName(`中${char}文`)).toBe(`中${char}文`);
    }
  });

  it('rejects non-ASCII rule IDs, source and parameter keys independently of localized names', () => {
    for (const field of ['id', 'code', 'paramValues'] as const) {
      const workspace = defaultWorkspace();
      if (field === 'paramValues') workspace.rules[0].paramValues = { '中文': 1 };
      else workspace.rules[0][field] = '中文';
      expect(parseWorkspace(JSON.stringify(workspace))).toBeNull();
    }
  });

  it('ignores legacy caches and starts from Chinese v3 defaults', () => {
    const old = defaultWorkspace(); old.rules[0].name = 'Legacy English Rule'; old.config.seed = 999;
    const getItem = vi.fn((key: string) => key === 'emergencing.workspace.v1' ? JSON.stringify(old) : null);
    vi.stubGlobal('localStorage', { getItem });
    expect(WORKSPACE_KEY).toBe('emergencing.workspace.v3');
    expect(readWorkspace()).toEqual(defaultWorkspace());
    expect(readWorkspace().rules[0].name).toMatch(/[\u4e00-\u9fff]/u);
    expect(getItem).not.toHaveBeenCalledWith('emergencing.workspace.v1');
  });

  it('clones defaults without structuredClone or mutating presets', () => {
    vi.stubGlobal('structuredClone', undefined);
    const workspace = defaultWorkspace();
    workspace.rules[0].paramValues.cohesion = 99;
    workspace.rules[0].code = 'p.damp(1);'; workspace.rules[0].scope.mode = 'selected';
    workspace.config.bounds.halfW = 99;
    expect(defaultWorkspace().rules).toEqual(PRESETS[0].rules);
    expect(defaultWorkspace().config.bounds.halfW).toBe(320);
  });
  it.each(['{', 'null', '[]', '{}'])('rejects malformed saved data: %s', raw => {
    expect(parseWorkspace(raw)).toBeNull();
  });
  it('rejects invalid fields instead of booting an invalid simulation', () => {
    const corruptions = [
      (w: ReturnType<typeof defaultWorkspace>) => { w.config.count = -1; },
      (w: ReturnType<typeof defaultWorkspace>) => { w.config.bounds.halfH = 0; },
      (w: ReturnType<typeof defaultWorkspace>) => { w.config.dt = 0; },
      (w: ReturnType<typeof defaultWorkspace>) => { w.config.damping = -1; },
      (w: ReturnType<typeof defaultWorkspace>) => { w.config.count = 65537; },
      (w: ReturnType<typeof defaultWorkspace>) => { w.rules[0].scope.groupsMask = 256; },
      (w: ReturnType<typeof defaultWorkspace>) => { w.rules[0].paramValues.bad = Infinity; },
      (w: ReturnType<typeof defaultWorkspace>) => { w.rules.push(structuredClone(w.rules[0])); },
      (w: ReturnType<typeof defaultWorkspace>) => { w.rules[0].code = 'const \u4e2d = 1;'; },
    ];
    for (const corrupt of corruptions) { const value = defaultWorkspace(); corrupt(value); expect(parseWorkspace(JSON.stringify(value))).toBeNull(); }
  });
  it('rejects enum lookalikes, out-of-range IDs and sentence-style names', () => {
    for (const [path, bad] of [
      [['config', 'boundary'], ['wrap']], [['config', 'colorMode'], ['group']],
      [['rules', 0, 'language'], ['js']], [['rules', 0, 'scope', 'mode'], ['all']],
      [['rules', 0, 'scope', 'rangeEnd'], 1800], [['rules', 0, 'scope', 'rangeStart'], 1],
      [['rules', 0, 'name'], 'Sentence.'],
    ] as const) {
      const value = defaultWorkspace();
      let target = value as unknown as Record<string | number, unknown>;
      for (const key of path.slice(0, -1)) target = target[key] as Record<string | number, unknown>;
      target[path[path.length - 1]] = bad;
      expect(parseWorkspace(JSON.stringify(value))).toBeNull();
    }
  });

  it('loads only the versioned key and tolerates blocked storage', () => {
    const saved = defaultWorkspace(); saved.config.seed = 99;
    const getItem = vi.fn(() => JSON.stringify(saved));
    vi.stubGlobal('localStorage', { getItem });
    expect(readWorkspace()).toEqual(saved);
    expect(getItem).toHaveBeenCalledWith(WORKSPACE_KEY);
    getItem.mockImplementation(() => { throw new Error('Blocked'); });
    expect(readWorkspace()).toEqual(defaultWorkspace());
  });
});

describe('metric history and subset helpers', () => {
  it('retains exactly 240 unique-tick samples, does not sample paused frames and resets on rewind', () => {
    const history = new SampleHistory();
    for (let tick = 0; tick < 300; tick++) { history.push(tick, tick); history.push(tick, 999); }
    expect(history.values).toHaveLength(240);
    expect(history.values[0]).toBe(60); expect(history.values.at(-1)).toBe(299);
    history.push(0, 0.5);
    expect(history.values).toEqual([0.5]);
    history.push(1, NaN);
    expect(history.values).toEqual([0.5, 0]);
  });
  it.each([0, 1, 600, 1200, 1800, 3000, 5000, 8000])('selects 15%% unique active IDs for count %i', count => {
    const ids = randomSubset(count, () => 0.75);
    expect(ids).toHaveLength(Math.round(count * 0.15));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every(id => Number.isInteger(id) && id >= 0 && id < count)).toBe(true);
  });
  it('matches the engine group palette exactly', () => {
    const store = new ParticleStore(4);
    store.resetSeeded(4, 42, 2, defaultWorkspace().config.bounds, 20);
    store.group.set([0, 1, 2, 3]);
    const colors = new Float32Array(12);
    encodeInstanceColors(store, 'group', colors, GROUP_COLORS.map((color, i) => ({ name: `G${i}`, color, ratio: 1 })));
    for (let group = 0; group < 4; group++) {
      const color = Number.parseInt(GROUP_COLORS[group].slice(1), 16);
      for (let channel = 0; channel < 3; channel++) expect(colors[group * 3 + channel]).toBeCloseTo(((color >> (16 - channel * 8)) & 255) / 255, 6);
    }
  });
});

describe('server-renderable UI shell', () => {
  it('renders the actual app with default controls and no forbidden visible copy', () => {
    vi.stubGlobal('localStorage', { getItem: () => null });
    const html = renderToStaticMarkup(createElement(App));
    for (const label of ['[涌现分析器]', '[暂停]', '[2D]', '[3D]', '[规则栈]', '[接口速查]', '[随机抽选 15%]', '[恢复默认]', '速度对齐序参量', '最大速率']) expect(html).toContain(label);
    expect(html).not.toMatch(/[\u00B7\u2022\u2219\u30FB\u2027\u3002]/u);
    expect(html).toContain('nearest8-cohesion');
  });
  it.each([true, false])('renders localized playback, boundary, color and telemetry controls: playing=%s', playing => {
    const world = new SimulationWorld({ count: 4 });
    world.setSelection([1, 3]); world.step(7);
    const html = renderToStaticMarkup(createElement(TopBar, {
      config: world.getConfig(), playing, snapshot: world.buildSnapshot(59.6), presetId: PRESETS[0].id,
      onConfig: vi.fn(), onTogglePlaying: vi.fn(), onStep: vi.fn(), onReset: vi.fn(), onPreset: vi.fn(), onResetDefault: vi.fn(),
    }));
    for (const text of ['[涌现分析器]', 'EMERGENCING // 2D / 3D 粒子规则实验台',
      'aria-label="空间维度"', 'aria-label="仿真控制"', 'aria-label="粒子数量"', 'aria-label="边界模式"',
      '<select aria-label="计算后端"', '<select aria-label="渲染样式"',
      'aria-label="着色模式"', 'aria-label="预设方案"', '[单步]', '[重置]', '[环面穿越]', '[弹性边界]',
      '[按分组]', '[按速率]', '[按密度]', '[恢复默认]', '步数 7 | 粒子 4 | 60 FPS | 已选 2', playing ? '[暂停]' : '[运行]']) {
      expect(html).toContain(text);
    }
  });

  it.each([2, 3] as const)('renders the localized %sD Y-up viewport hints', dim => {
    const html = renderToStaticMarkup(createElement(ViewportCanvas, {
      dim, snapshot: null, bounds: defaultWorkspace().config.bounds, onBoxSelect: vi.fn(),
    }));
    expect(html).toContain('[重置视角]');
    expect(html).toContain('aria-label="粒子仿真视口"');
    expect(html).toContain(dim === 2 ? '[2D 正交视图] 左键拖拽平移 | 滚轮缩放 | Shift+拖拽框选粒子'
      : '[3D 轨道视图] 左键旋转 | 右键平移 | 滚轮缩放 | Shift+拖拽框选粒子');
  });

  it('opens the Chinese API drawer without translating its ASCII source or identifiers', async () => {
    const { window, container } = faultTestDom();
    const root = createRoot(container);
    const add = vi.fn(), random = vi.fn(), clear = vi.fn();
    try {
      await act(() => root.render(createElement(StrictMode, null, createElement(RuleWorkbench, {
        rules: [], count: 0, selectedCount: 0, diagnostics: {}, paramSpecs: {},
        onChangeRule: vi.fn(), onAddRule: add, onDeleteRule: vi.fn(), onUpdateParams: vi.fn(),
        onRandomSelection: random, onClearSelection: clear,
      }))));
      const drawerButton = container.querySelector<HTMLButtonElement>('[aria-controls="api-reference"]')!;
      expect(drawerButton.textContent).toBe('[接口速查]');
      expect(drawerButton.getAttribute('aria-expanded')).toBe('false');
      await act(() => drawerButton.click());
      const drawer = container.querySelector('#api-reference')!;
      expect(drawerButton.getAttribute('aria-expanded')).toBe('true');
      expect(drawer.querySelector('h3')!.textContent).toBe('[JS 规则接口] 只读快照输入 / 同步累加输出 | 代码保持纯英文免切输入法');
      expect(drawer.querySelector('pre')!.textContent).toBe(API_EXAMPLES);
      expect(drawer.querySelector('pre')!.textContent).toMatch(/^[\x00-\x7F]+$/);
      expect(drawer.textContent).toContain('统一 Y 轴向上 / 2D 自动锁定 Z = 0 / 分组掩码 G0=1 G1=2 G2=4 G3=8');
      expect([...drawer.querySelectorAll('dt')].map(node => node.textContent)).toEqual(PARTICLE_COMPLETIONS.map(item => item.label));
      for (const node of drawer.querySelectorAll('dd')) expect(node.textContent).toMatch(/[\u4e00-\u9fff]/u);
      const dslTab = [...drawer.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === '[DSL 语法]')!;
      await act(() => dslTab.click());
      expect(dslTab.getAttribute('aria-selected')).toBe('true');
      expect(drawer.querySelector('pre')!.textContent).toBe(DSL_API_EXAMPLES);
      expect([...drawer.querySelectorAll('dt')].map(node => node.textContent)).toEqual(DSL_COMPLETIONS.map(item => item.label));
      await act(() => [...drawer.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === '[JS 接口]')!.click());
      expect(drawer.querySelector('pre')!.textContent).toBe(API_EXAMPLES);
      for (const [label, callback] of [['[+ 新增运动规则]', add], ['[随机抽选 15%]', random], ['[清空选择]', clear]] as const) {
        const button = [...container.querySelectorAll('button')].find(node => node.textContent === label)!;
        await act(() => button.click());
        expect(callback).toHaveBeenCalledOnce();
      }
      await act(() => drawerButton.click());
      expect(container.querySelector('#api-reference')).toBeNull();
    } finally { await act(() => root.unmount()); window.close(); }
  });

  it('renders an empty stack and worker diagnostics without losing selection helpers', () => {
    const html = renderToStaticMarkup(createElement(RuleWorkbench, { rules: [], count: 0, selectedCount: 0,
      diagnostics: { $worker: '[TIMEOUT] 规则执行超时 / 已自动重启工作线程并停用该规则' }, paramSpecs: {}, onChangeRule: vi.fn(),
      onAddRule: vi.fn(), onDeleteRule: vi.fn(), onUpdateParams: vi.fn(), onRandomSelection: vi.fn(), onClearSelection: vi.fn() }));
    expect(html).toContain('[暂无规则]'); expect(html).toContain('role="alert"');
    expect(html).toContain('[TIMEOUT]'); expect(html).toContain('当前已选子集: 0');
  });
  it.each(['all', 'groups', 'selected', 'range'] as const)('renders %s scope controls from the real rule model', mode => {
    const rule = defaultWorkspace().rules[0];
    rule.scope.mode = mode;
    const html = renderToStaticMarkup(createElement(RuleWorkbench, { rules: [rule], count: 1800, selectedCount: 270,
      diagnostics: {}, paramSpecs: {}, onChangeRule: vi.fn(), onAddRule: vi.fn(), onDeleteRule: vi.fn(),
      onUpdateParams: vi.fn(), onRandomSelection: vi.fn(), onClearSelection: vi.fn() }));
    expect(html).toContain('当前已选子集: 270');
    expect(html).toContain('aria-pressed="true">' + ({ all: '[全部粒子]', groups: '[指定分组]', selected: '[框选子集]', range: '[ID 区间]' }[mode]));
    if (mode === 'groups') for (let group = 0; group < defaultWorkspace().config.groups.length; group++) { expect(html).toContain('[G' + group + ']'); expect(html).toContain(GROUP_COLORS[group]); }
    if (mode === 'selected') expect(html).toContain('按住 Shift 在视口拖拽框选');
    if (mode === 'range') { expect(html).toContain('起始 ID'); expect(html).toContain('结束 ID'); expect(html).toContain('max="1799"'); }
  });

  it('renders live parameter bounds, override values, defaults and compiler diagnostics', () => {
    const rule = defaultWorkspace().rules[0]; rule.language = 'dsl'; rule.paramValues.gain = 2.5;
    const html = renderToStaticMarkup(createElement(RuleWorkbench, { rules: [rule], count: 1800, selectedCount: 0,
      diagnostics: { [rule.id]: '[DSL 类型错误] 第 2 行: 需要 vec3 / 实际为 num' },
      paramSpecs: { [rule.id]: [{ key: 'gain', defaultValue: 1, min: 0, max: 10, step: 0.1 }] },
      onChangeRule: vi.fn(), onAddRule: vi.fn(), onDeleteRule: vi.fn(), onUpdateParams: vi.fn(), onRandomSelection: vi.fn(), onClearSelection: vi.fn() }));
    for (const text of ['[gain]', '2.5', '[默认]', 'min="0"', 'max="10"', 'step="0.1"', 'role="alert"', '[DSL 类型错误] 第 2 行', '[DSL 规则]']) expect(html).toContain(text);
    expect(rule.code).toBe(PRESETS[0].rules[0].code);
  });

  it('renders all four accessible sparkline canvases and bounded world sliders', () => {
    const html = renderToStaticMarkup(createElement(MetricsPanel, { config: defaultWorkspace().config, snapshot: null, onConfig: vi.fn() }));
    expect(html.match(/<canvas /g)).toHaveLength(4);
    expect(html).toContain('最近 240 步采样曲线'); expect(html).toContain('max="2.5"');
    expect(html).toContain('min="20"'); expect(html).toContain('max="400"'); expect(html).toContain('[换种重排]');
  });
});

describe('visible runtime fault recovery', () => {
  it('sanitizes every forbidden separator and trailing periods on every line', () => {
    const input = 'Shader\u00B7\u2022\u2219\u30FB\u2027failed\u3002...  \n  at render...\nlast line.';
    const clean = sanitizeFaultText(input);
    expect(clean).toBe('Shader/////failed  \n  at render\nlast line');
    expect(clean).not.toMatch(/[\u00B7\u2022\u2219\u30FB\u2027\u3002]/u);
    expect(clean.split('\n').every(line => !/\.\s*$/.test(line))).toBe(true);
    expect(sanitizeFaultText(new Error('Context\u2022lost.'))).toBe('Error: Context/lost');
    expect(sanitizeFaultText(42)).toBe('42');
    expect(sanitizeFaultText(null)).toBe('null');
    expect(sanitizeFaultText(undefined)).toBe('undefined');
    expect(sanitizeFaultText({ toString() { throw new Error('No conversion'); } })).toBe('未知运行异常');
  });

  it('catches a throwing child in StrictMode, shows a sanitized bounded stack and retries', async () => {
    const { window, container } = faultTestDom();
    const root = createRoot(container, { onCaughtError: vi.fn() });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const caught = vi.spyOn(ErrorBoundary.prototype, 'componentDidCatch');
    const fault = new Error('Shader\u2022failed\u3002...');
    fault.name = 'Type\u00B7Error';
    fault.stack = [fault.toString(), ...Array.from({ length: 20 }, (_, index) => `  at frame${index}\u2219pass...`)].join('\n');
    let broken = true;
    function ThrowingChild() {
      if (broken) throw fault;
      return createElement('div', null, '[VIEWPORT RECOVERED]');
    }
    try {
      await act(() => root.render(createElement(StrictMode, null,
        createElement(ErrorBoundary, { label: '视口', children: createElement(ThrowingChild) }))));
      const panel = container.querySelector('section[role="alert"]')!;
      expect(panel.getAttribute('aria-label')).toBe('运行异常 视口');
      expect(panel.textContent).toContain('[运行异常 // 视口]');
      expect(panel.textContent).toContain('Type/Error: Shader/failed');
      const stack = panel.querySelector('pre')!.textContent!;
      expect(stack.split('\n')).toHaveLength(12);
      expect(stack).toContain('at frame10/pass');
      expect(stack).not.toContain('at frame11');
      expect(panel.textContent).not.toMatch(/[\u00B7\u2022\u2219\u30FB\u2027\u3002]/u);
      expect(stack).not.toMatch(/\.\s*$/m);
      expect(caught).toHaveBeenCalledWith(fault, expect.objectContaining({ componentStack: expect.any(String) }));
      expect(logged).toHaveBeenCalled();
      broken = false;
      await act(() => panel.querySelector('button')!.click());
      expect(container.textContent).toBe('[VIEWPORT RECOVERED]');
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally { await act(() => root.unmount()); window.close(); }
  });

  it('normalizes non-Error throws and supplies a summary for an empty error message', () => {
    const boundary = new ErrorBoundary({ label: '编辑器', children: null });
    boundary.state = ErrorBoundary.getDerivedStateFromError('Editor\u2027failed...');
    let html = renderToStaticMarkup(boundary.render());
    expect(html).toContain('[运行异常 // 编辑器]');
    expect(html).toContain('Editor/failed');
    const error = new Error(''); error.stack = undefined;
    boundary.state = ErrorBoundary.getDerivedStateFromError(error);
    html = renderToStaticMarkup(boundary.render());
    expect(html).toContain('未知运行异常');
    expect(html).not.toContain('<pre>');
    error.name = 'TypeError...'; error.message = '\u3002...';
    html = renderToStaticMarkup(boundary.render());
    expect(html).toContain('TypeError: 未知运行异常');
  });

  it.each(['error', 'unhandledrejection'] as const)('shows uncaught %s and stack text without replacing a mounted UI', type => {
    const { window, container } = faultTestDom();
    const remove = installWindowFaultHandlers(container, window);
    const fault = new Error('Context\u00B7lost\u3002...');
    fault.stack = 'Error: Context\u2022lost.\n  at draw\u30FBframe...';
    const dispatch = () => {
      if (type === 'error') window.dispatchEvent(new window.ErrorEvent(type, { error: fault }));
      else window.dispatchEvent(Object.assign(new window.Event(type), { reason: fault }));
    };
    try {
      for (const initial of ['', '   ', '<span></span>', 'text without child elements']) {
        container.innerHTML = initial;
        dispatch();
        const panel = container.querySelector('pre[role="alert"]')!;
        expect(panel.className).toBe('runtime-fault');
        expect(panel.textContent).toContain('[运行异常 // 全局窗口]');
        expect(panel.textContent).toContain('Context/lost');
        expect(panel.textContent).toContain('at draw/frame');
        expect(panel.textContent).not.toMatch(/[\u00B7\u2022\u2219\u30FB\u2027\u3002]|\.\s*$/mu);
      }
      container.innerHTML = '<main>[MOUNTED UI]</main>';
      dispatch();
      expect(container.innerHTML).toBe('<main>[MOUNTED UI]</main>');
      remove();
      container.replaceChildren();
      dispatch();
      expect(container.childElementCount).toBe(0);
    } finally { remove(); window.close(); }
  });

  it('uses error messages when no Error is supplied and inserts diagnostics as text, not HTML', () => {
    const { window, container } = faultTestDom();
    const remove = installWindowFaultHandlers(container);
    try {
      window.dispatchEvent(new window.ErrorEvent('error', { message: '<script>bad()</script>\u2027blocked.' }));
      expect(container.querySelector('script')).toBeNull();
      expect(container.querySelector('pre')!.textContent).toContain('<script>bad()</script>/blocked');
    } finally { remove(); window.close(); }
  });

  it('deactivates listeners even when an injected window exposes only addEventListener', () => {
    const { window, container } = faultTestDom();
    const listeners: Record<string, EventListenerOrEventListenerObject> = {};
    const remove = installWindowFaultHandlers(container, {
      addEventListener: ((type: string, listener: EventListenerOrEventListenerObject) => { listeners[type] = listener; }) as Window['addEventListener'],
    });
    remove();
    (listeners.error as EventListener)(new window.ErrorEvent('error', { message: 'After disposal' }));
    expect(container.childElementCount).toBe(0);
    window.close();
  });
});

describe('headless StrictMode canvas lifecycle', () => {
  it('renders the last instance and releases each mesh when switching from glow to solid', async () => {
    const { window, container } = faultTestDom();
    const root = createRoot(container);
    let frame: FrameRequestCallback;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1; });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const render = vi.fn((_scene: THREE.Scene, _camera: THREE.Camera) => {});
    vi.mocked(THREE.WebGLRenderer).mockImplementation(function () {
      return { domElement: document.createElement('canvas'), setPixelRatio: vi.fn(), setSize: vi.fn(),
        setClearColor: vi.fn(), render, dispose: vi.fn(), forceContextLoss: vi.fn() } as unknown as THREE.WebGLRenderer;
    });
    const world = new SimulationWorld({ count: 1, dim: 3 });
    const snapshot = { ...world.buildSnapshot(), count: MAX_PARTICLES, positions: new Float32Array(MAX_PARTICLES * 3),
      colors: new Float32Array(MAX_PARTICLES * 3), scales: new Float32Array(MAX_PARTICLES).fill(1) };
    snapshot.positions.set([4, 5, -6], (MAX_PARTICLES - 1) * 3);
    snapshot.colors.set([1, 0.5, 0], (MAX_PARTICLES - 1) * 3);
    snapshot.scales[MAX_PARTICLES - 1] = 1.5;
    const draw = async (renderStyle: 'glow' | 'solid') => {
      await act(() => root.render(createElement(StrictMode, null, createElement(ViewportCanvas,
        { snapshot, renderStyle, dim: 3, bounds: world.getConfig().bounds, onBoxSelect: vi.fn() }))));
      await act(() => frame(0));
      expect(container.querySelectorAll('canvas')).toHaveLength(1);
      expect(container.querySelector('[role="status"]')).toBeNull();
      const scene = render.mock.lastCall![0];
      const mesh = scene.children.find(child => child instanceof THREE.InstancedMesh) as THREE.InstancedMesh;
      expect(mesh.count).toBe(MAX_PARTICLES);
      expect(mesh.instanceMatrix.count).toBe(MAX_PARTICLES);
      expect(mesh.instanceMatrix.getX(MAX_PARTICLES - 1)).toBe(1.5);
      expect(Array.from(mesh.instanceMatrix.array.slice(-4))).toEqual([4, 5, -6, 1]);
      expect(Array.from(mesh.instanceColor!.array.slice(-3))).toEqual([1, 0.5, 0]);
      return mesh;
    };
    try {
      const glow = await draw('glow');
      expect(glow.geometry).toBeInstanceOf(THREE.PlaneGeometry);
      expect(glow.geometry).toMatchObject({ parameters: { width: 8.6, height: 8.6 } });
      expect(glow.geometry.index!.count).toBe(6);
      expect(glow.material).toBeInstanceOf(THREE.ShaderMaterial);
      const shader = glow.material as THREE.ShaderMaterial;
      expect(shader).toMatchObject({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
      expect(shader.vertexShader).toContain('mvCenter.xy += position.xy * s');
      expect(shader.vertexShader).toContain('vColor = instanceColor');
      expect(shader.fragmentShader).toContain('exp(-r * r * 11.0)');
      expect(shader.fragmentShader).toContain('pow(1.0 - r, 2.3)');
      const disposeGeometry = vi.spyOn(glow.geometry, 'dispose');
      const disposeShader = vi.spyOn(shader, 'dispose');
      const orbit = render.mock.lastCall![1];
      orbit.position.set(500, 300, -800);
      await act(() => frame(16));
      const pose = orbit.position.clone();
      const solid = await draw('solid');
      const restored = render.mock.lastCall![1];
      expect(restored.position.distanceTo(pose)).toBeLessThan(1e-6);
      container.querySelector('canvas')!.dispatchEvent(new window.MouseEvent('dblclick'));
      expect(restored.position.distanceTo(pose)).toBeGreaterThan(1);
      expect(disposeGeometry).toHaveBeenCalledOnce();
      expect(disposeShader).toHaveBeenCalledOnce();
      expect(solid.geometry).toBeInstanceOf(THREE.SphereGeometry);
      expect(solid.geometry).toMatchObject({ parameters: { radius: 2.6, widthSegments: 10, heightSegments: 8 } });
      expect(solid.material).toBeInstanceOf(THREE.MeshBasicMaterial);
      expect(solid.material).toMatchObject({ transparent: false, depthWrite: true, blending: THREE.NormalBlending });
    } finally { await act(() => root.unmount()); window.close(); }
    expect(container.querySelector('canvas')).toBeNull();
  });

  it.each(['missing', 'throwing'] as const)('keeps metrics mounted with a %s 2D context and no ResizeObserver', async mode => {
    const { window, container } = faultTestDom();
    vi.stubGlobal('ResizeObserver', undefined);
    vi.spyOn(window.HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      if (mode === 'throwing') throw new Error('Canvas unavailable');
      return null;
    });
    const root = createRoot(container);
    try {
      await act(() => root.render(createElement(StrictMode, null, createElement(MetricsPanel,
        { config: defaultWorkspace().config, snapshot: null, onConfig: vi.fn() }))));
      expect(container.querySelectorAll('canvas')).toHaveLength(4);
      expect(container.textContent).toContain('速度对齐序参量');
    } finally { await act(() => root.unmount()); window.close(); }
  });

  it('skips invalid sizes and reuses unchanged sparkline backing stores across samples', async () => {
    const { window, container } = faultTestDom();
    vi.stubGlobal('ResizeObserver', undefined);
    const context = { setTransform: vi.fn(), clearRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn() };
    vi.spyOn(window.HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as ReturnType<HTMLCanvasElement['getContext']>);
    const rect = vi.spyOn(window.HTMLCanvasElement.prototype, 'getBoundingClientRect');
    const widthSet = vi.spyOn(window.HTMLCanvasElement.prototype, 'width', 'set');
    const heightSet = vi.spyOn(window.HTMLCanvasElement.prototype, 'height', 'set');
    const root = createRoot(container);
    const client = new (await import('../src/worker/simClient')).SimClient({ count: 0 });
    const render = async (width: number, height: number) => {
      rect.mockReturnValue(new window.DOMRect(0, 0, width, height));
      client.stepOnce();
      await act(() => root.render(createElement(StrictMode, null, createElement(MetricsPanel,
        { config: client.getState().config, snapshot: client.getState().snapshot, onConfig: vi.fn() }))));
    };
    try {
      for (const [width, height] of [[0, 48], [120, 0], [NaN, 48], [120, Infinity]]) await render(width, height);
      expect(context.clearRect).not.toHaveBeenCalled();
      expect(widthSet).not.toHaveBeenCalled();
      expect(heightSet).not.toHaveBeenCalled();
      await render(120, 48);
      expect(widthSet).toHaveBeenCalledTimes(4);
      expect(heightSet).toHaveBeenCalledTimes(4);
      widthSet.mockClear(); heightSet.mockClear(); context.clearRect.mockClear();
      await render(120, 48);
      expect(context.clearRect).toHaveBeenCalledTimes(4);
      expect(widthSet).not.toHaveBeenCalled();
      expect(heightSet).not.toHaveBeenCalled();
    } finally { client.dispose(); await act(() => root.unmount()); window.close(); }
  });

  it('retries software GL, remounts after lost-context cleanup and halts a faulty frame', async () => {
    const { window, container } = faultTestDom();
    vi.stubGlobal('ResizeObserver', undefined);
    const pending = new Map<number, FrameRequestCallback>();
    let sequence = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { pending.set(++sequence, callback); return sequence; });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => pending.delete(id));
    const renderers: { domElement: HTMLCanvasElement; render: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>; forceContextLoss: ReturnType<typeof vi.fn> }[] = [];
    const construct = vi.mocked(THREE.WebGLRenderer).mockClear().mockImplementation(function (options) {
      if (options?.antialias) throw new Error('High performance GL unavailable');
      const renderer = { domElement: window.document.createElement('canvas'),
        setPixelRatio: vi.fn(), setClearColor: vi.fn(), setSize: vi.fn(),
        render: vi.fn(() => { throw new Error('Shader fault'); }),
        dispose: vi.fn(() => { throw new Error('Context already lost'); }),
        forceContextLoss: vi.fn(() => { throw new Error('Context already lost'); }) };
      renderers.push(renderer);
      return renderer as unknown as THREE.WebGLRenderer;
    });
    const root = createRoot(container);
    try {
      await act(() => root.render(createElement(StrictMode, null, createElement(ViewportCanvas,
        { snapshot: null, dim: 2, bounds: defaultWorkspace().config.bounds, onBoxSelect: vi.fn() }))));
      expect(construct.mock.calls.map(([options]) => options)).toEqual([
        { antialias: true, powerPreference: 'high-performance' }, { antialias: false },
        { antialias: true, powerPreference: 'high-performance' }, { antialias: false },
      ]);
      expect(renderers[0].dispose).toHaveBeenCalledOnce();
      expect(renderers[0].forceContextLoss).toHaveBeenCalledOnce();
      expect(container.querySelectorAll('canvas')).toHaveLength(1);
      expect(pending.size).toBe(1);
      const [id, frame] = [...pending][0];
      await act(() => { pending.delete(id); frame(0); });
      expect(container.textContent).toContain('[WebGL 渲染异常] 画面更新已中止');
      expect(pending.size).toBe(0);
      expect(renderers[1].render).toHaveBeenCalledOnce();
    } finally { await act(() => root.unmount()); window.close(); }
    expect(renderers[1].dispose).toHaveBeenCalledOnce();
    expect(renderers[1].forceContextLoss).toHaveBeenCalledOnce();
    expect(container.querySelectorAll('canvas')).toHaveLength(0);
  });

  it('shows a visible status when both WebGL renderer attempts fail', async () => {
    const { window, container } = faultTestDom();
    vi.mocked(THREE.WebGLRenderer).mockImplementation(() => { throw new Error('No GL context'); });
    const root = createRoot(container);
    try {
      await act(() => root.render(createElement(StrictMode, null, createElement(ViewportCanvas,
        { snapshot: null, dim: 2, bounds: defaultWorkspace().config.bounds, onBoxSelect: vi.fn() }))));
      expect(container.querySelector('[role="status"]')!.textContent).toBe('[WebGL 不可用] 请检查浏览器硬件加速设置');
    } finally { await act(() => root.unmount()); window.close(); }
  });
});


function editorTestDom() {
  const dom = faultTestDom();
  Object.assign(dom.window, { requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn() });
  for (const name of ['MutationObserver', 'Node', 'Text', 'HTMLElement', 'Window', 'DOMRect'] as const) {
    vi.stubGlobal(name, dom.window[name]);
  }
  vi.stubGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  return dom;
}

describe('EmergenceDSL editor experience', () => {
  it.each(['nb.', 'nb.mean_', 'n.', 'n.mem[', 'param', 'let nb = nea'])('completes only the matching DSL context in %s', doc => {
    const result = dslCompletions(new CompletionContext(EditorState.create({ doc }), doc.length, false))!;
    expect(result).not.toBeNull();
    const token = doc.slice(doc.lastIndexOf(' ') + 1);
    expect(result.from).toBe(doc.length - token.length);
    expect(result.validFor.test(token)).toBe(true);
    const prefix = token.startsWith('nb.') ? 'nb.' : token.startsWith('n.') ? 'n.' : null;
    expect(result.options.every(item => prefix ? item.label.startsWith(prefix) : !item.label.includes('.'))).toBe(true);
    if (token === 'param') expect(result.options.find(item => item.label === 'param')!.apply).toBe('param gain = 1.2 [0 .. 5 : 0.05]');
    if (prefix) expect(result.options.map(item => item.label)).toEqual(DSL_COMPLETIONS.filter(item => item.label.startsWith(prefix)).map(item => item.label));
  });

  it('does not complete in comments or unknown members but supports explicit empty completion', () => {
    for (const doc of [' ', '# param', '// nearest', '/* pos\nnb.', 'custom.']) {
      expect(dslCompletions(new CompletionContext(EditorState.create({ doc }), doc.length, false))).toBeNull();
    }
    const result = dslCompletions(new CompletionContext(EditorState.create(), 0, true))!;
    expect(result.from).toBe(0);
    for (const label of ['param', 'for n in nb', 'nearest', 'within', 'force', 'vel_delta', 'mem[0]', 'G7', 'ALL', 'cross']) {
      expect(result.options.some(item => item.label === label)).toBe(true);
    }
    expect(new Set(DSL_COMPLETIONS.map(item => item.label)).size).toBe(DSL_COMPLETIONS.length);
  });

  it.each([NEW_DSL_RULE_CODE, NEW_DSL_COLOR_RULE_CODE, DSL_API_EXAMPLES])('compiles each ASCII DSL starter and showcase', code => {
    expect(code).toMatch(/^[\x00-\x7F]+$/);
    expect(new DslRuleCompiler().compile(code)).toMatchObject({ ok: true, transpiledJs: expect.any(String) });
  });

  it('decorates DSL comments, keywords, outputs, functions, numbers and range punctuation and refreshes edits', () => {
    const { container, window } = editorTestDom();
    const doc = '# param hidden\n// accel hidden\n/* nearest\nwithin hidden */\nparam gain = 1.2 [0 .. 5 : 0.05]\nlet nb = nearest(8, 90)\naccel += vec(0, -9.8, 0)';
    const view = new EditorView({ parent: container, doc, extensions: [dslHighlighting] });
    try {
      const texts = (kind: string) => [...container.querySelectorAll(`.cm-dsl-${kind}`)].map(node => node.textContent).join(' ');
      expect(texts('comment')).toContain('# param hidden');
      expect(texts('comment')).toContain('// accel hidden');
      expect(texts('comment')).toContain('within hidden */');
      expect(texts('keyword')).toBe('param let');
      expect(texts('builtin')).toBe('accel');
      expect(texts('fn')).toBe('nearest vec');
      expect(texts('number')).toContain('[ 0 .. 5 : 0.05 ]');
      expect(texts('number')).toContain('1.2');
      view.dispatch({ changes: { from: 0, to: doc.length, insert: '/* accel\nparam' } });
      expect(texts('keyword')).toBe('');
      expect(texts('comment')).toContain('param');
      view.dispatch({ changes: { from: view.state.doc.length, insert: ' */\ncolor = rgb(255, 0, 0)' } });
      expect(texts('builtin')).toBe('color');
      expect(texts('fn')).toBe('rgb');
      const plugin = view.plugin(dslHighlighting)!;
      expect(plugin.decorations.size).toBeGreaterThan(0);
      plugin.decorations.between(0, view.state.doc.length, (from, to) => {
        expect(view.visibleRanges.some(range => from >= range.from && to <= range.to)).toBe(true);
      });
    } finally { view.destroy(); window.close(); }
  });

  it('rebuilds visible-range decorations when scrolling into and out of a multiline comment', () => {
    const { container, window } = editorTestDom();
    const doc = '/*\n' + 'param accel nearest\n'.repeat(200) + '*/\nparam gain = 1';
    const view = new EditorView({ parent: container, doc, extensions: [dslHighlighting] });
    try {
      const plugin = view.plugin(dslHighlighting)!;
      const range = { from: view.state.doc.line(151).from, to: view.state.doc.line(153).to };
      const viewport = vi.spyOn(view, 'visibleRanges', 'get').mockReturnValue([range]);
      plugin.update({ view, docChanged: false, viewportChanged: true } as ViewUpdate);
      const marks: { from: number; to: number; class: string }[] = [];
      plugin.decorations.between(0, doc.length, (from, to, mark) => { marks.push({ from, to, class: mark.spec.class }); });
      expect(marks).toEqual([{ ...range, class: 'cm-dsl-comment' }]);
      viewport.mockReturnValue([{ from: doc.lastIndexOf('param'), to: doc.length }]);
      plugin.update({ view, docChanged: false, viewportChanged: true } as ViewUpdate);
      const classes: string[] = [];
      plugin.decorations.between(0, doc.length, (_from, _to, mark) => { classes.push(mark.spec.class); });
      expect(classes).toEqual(['cm-dsl-keyword', 'cm-dsl-number']);
      viewport.mockRestore();
    } finally { view.destroy(); window.close(); }
  });

  it('reconfigures a mounted CodeEditor without replacing DOM, selection, callbacks or undo history', async () => {
    const { container, window } = editorTestDom();
    const root = createRoot(container);
    const onChange = vi.fn(), onApply = vi.fn();
    const render = (language: RuleLanguage) => root.render(createElement(CodeEditor, { value: 'accel += vec(0, 1, 0)', language, onChange, onApply }));
    try {
      await act(() => render('js'));
      const dom = container.querySelector<HTMLElement>('.cm-editor')!;
      const view = EditorView.findFromDOM(dom)!;
      await act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: '\n# note' }, selection: { anchor: 2 } }));
      expect(undoDepth(view.state)).toBe(1);
      await act(() => render('dsl'));
      expect(container.querySelector('.cm-editor')).toBe(dom);
      expect(EditorView.findFromDOM(dom)).toBe(view);
      expect(view.state.selection.main.head).toBe(2);
      expect(undoDepth(view.state)).toBe(1);
      expect(container.querySelector('.cm-dsl-builtin')!.textContent).toBe('accel');
      expect(view.plugin(dslHighlighting)).not.toBeNull();
      await act(() => render('js'));
      expect(view.plugin(dslHighlighting)).toBeNull();
      expect(container.querySelector('.cm-dsl-builtin')).toBeNull();
      await act(() => { undo(view); });
      expect(view.state.doc.toString()).toBe('accel += vec(0, 1, 0)');
      expect(onChange).toHaveBeenCalledTimes(2);
      const apply = view.state.facet(keymap).flat().find(binding => binding.key === 'Mod-Enter')!;
      expect(apply.run!(view)).toBe(true);
      expect(onApply).toHaveBeenCalledOnce();
    } finally { await act(() => root.unmount()); window.close(); }
  });
});

describe('DSL rule card integration', () => {
  it('switches between read-only WGSL and JS previews of the live draft without applying it', async () => {
    const { container, window } = editorTestDom();
    const root = createRoot(container);
    const onChangeRule = vi.fn();
    const rule = PRESETS.find(p => p.id === 'dsl-supernova-shockwave')!.rules[0];
    const preview = () => container.querySelector('.compiled-preview pre');
    try {
      await act(() => root.render(createElement(RuleWorkbench, {
        rules: [rule, PRESETS[0].rules[0]], count: 8000, selectedCount: 0, diagnostics: {}, paramSpecs: {},
        onChangeRule, onAddRule: vi.fn(), onDeleteRule: vi.fn(), onUpdateParams: vi.fn(),
        onRandomSelection: vi.fn(), onClearSelection: vi.fn(),
      })));
      const buttons = [...container.querySelectorAll<HTMLButtonElement>('.compiled-preview button')];
      expect(buttons.map(b => b.textContent)).toEqual(['[查看编译 JS]', '[查看 WGSL]']);
      const [js, wgsl] = buttons;
      expect(preview()).toBeNull();
      await act(() => wgsl.click());
      expect(wgsl.getAttribute('aria-expanded')).toBe('true');
      expect(container.textContent).toContain('当前草稿 WebGPU WGSL 计算着色器 / 仅供查看 / 不应用规则');
      expect(preview()!.textContent).toContain('@compute @workgroup_size(64)');
      expect(preview()!.textContent).toBe(new DslRuleCompiler().compile(rule.code).transpiledWgsl);
      const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
      const edit = (insert: string) => act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert } }));
      await edit('let =');
      expect(preview()!.getAttribute('role')).toBe('alert');
      expect(preview()!.textContent).toBe(new DslRuleCompiler().compile('let =').error);
      await edit('accel.y -= 37');
      const draft = new DslRuleCompiler().compile('accel.y -= 37');
      expect(preview()!.textContent).toBe(draft.transpiledWgsl);
      await act(() => js.click());
      expect(wgsl.getAttribute('aria-expanded')).toBe('false');
      expect(preview()!.textContent).toBe(draft.transpiledJs);
      await act(() => wgsl.click());
      await act(() => wgsl.click());
      expect(preview()).toBeNull();
      expect(onChangeRule).not.toHaveBeenCalled();
    } finally { await act(() => root.unmount()); window.close(); }
  });

  it.each([[NEW_RULE_CODE, NEW_DSL_RULE_CODE], [NEW_COLOR_RULE_CODE, NEW_DSL_COLOR_RULE_CODE]])('swaps only untouched default templates and previews scalarized JS', async (js, dsl) => {
    const { container, window } = editorTestDom();
    const root = createRoot(container);
    let current: RuleSpec = { ...defaultWorkspace().rules[0], language: 'js', code: js, paramValues: { gain: 2 } };
    function Harness() {
      const [rule, setRule] = useState(current);
      current = rule;
      return createElement(RuleWorkbench, { rules: [rule], count: 100, selectedCount: 0, diagnostics: {}, paramSpecs: {},
        onChangeRule: (_id, patch) => setRule(previous => ({ ...previous, ...patch })), onAddRule: vi.fn(), onDeleteRule: vi.fn(),
        onUpdateParams: vi.fn(), onRandomSelection: vi.fn(), onClearSelection: vi.fn() });
    }
    const click = async (label: string) => { await act(() => [...container.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === label)!.click()); };
    try {
      await act(() => root.render(createElement(Harness)));
      const editorDom = container.querySelector<HTMLElement>('.cm-editor')!;
      await click('[DSL 规则]');
      expect(current).toMatchObject({ language: 'dsl', code: dsl, paramValues: {} });
      expect(container.querySelector('.cm-editor')).toBe(editorDom);
      const view = EditorView.findFromDOM(editorDom)!;
      expect(view.state.doc.toString()).toBe(dsl);
      expect(view.plugin(dslHighlighting)).not.toBeNull();
      await click('[查看编译 JS]');
      expect(container.querySelector('.compiled-preview pre')!.textContent).toBe(new DslRuleCompiler().compile(dsl).transpiledJs);
      await act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'let =' } }));
      expect(container.querySelector('.compiled-preview [role="alert"]')!.textContent).toContain('[DSL');
      expect(current.code).toBe(dsl);
      await act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'accel.y += -5' } }));
      expect(container.querySelector('.compiled-preview pre')!.textContent).toBe(new DslRuleCompiler().compile('accel.y += -5').transpiledJs);
      expect(current.code).toBe(dsl);
      await act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: dsl } }));
      await click('[JS 规则]');
      expect(current).toMatchObject({ language: 'js', code: js });
      expect(view.state.doc.toString()).toBe(js);
      expect(container.querySelector('.compiled-preview')).toBeNull();
      expect(container.querySelector('.cm-editor')).toBe(editorDom);
    } finally { await act(() => root.unmount()); window.close(); }
  });

  it.each(['js', 'dsl'] as const)('preserves modified saved source and unapplied drafts when switching from %s', async language => {
    const { container, window } = editorTestDom();
    const root = createRoot(container);
    const original = language === 'js' ? NEW_RULE_CODE : NEW_DSL_RULE_CODE;
    let current: RuleSpec = { ...defaultWorkspace().rules[0], language, code: original, paramValues: { gain: 2 } };
    const changes = vi.fn();
    function Harness() {
      const [rule, setRule] = useState(current);
      current = rule;
      return createElement(RuleWorkbench, { rules: [rule], count: 100, selectedCount: 0, diagnostics: {}, paramSpecs: {},
        onChangeRule: (_id, patch) => { changes(patch); setRule(previous => ({ ...previous, ...patch })); }, onAddRule: vi.fn(), onDeleteRule: vi.fn(),
        onUpdateParams: vi.fn(), onRandomSelection: vi.fn(), onClearSelection: vi.fn() });
    }
    const click = async (label: string) => { await act(() => [...container.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === label)!.click()); };
    try {
      await act(() => root.render(createElement(Harness)));
      const editorDom = container.querySelector<HTMLElement>('.cm-editor')!;
      const view = EditorView.findFromDOM(editorDom)!;
      const modified = original + '\n// Custom draft';
      await act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: '\n// Custom draft' } }));
      await click(language === 'js' ? '[DSL 规则]' : '[JS 规则]');
      expect(changes).toHaveBeenLastCalledWith({ language: language === 'js' ? 'dsl' : 'js' });
      expect(current.code).toBe(original);
      expect(current.paramValues).toEqual({ gain: 2 });
      expect(view.state.doc.toString()).toBe(modified);
      await click(language === 'js' ? '[JS 规则]' : '[DSL 规则]');
      await click('[应用规则 / Ctrl+Enter]');
      expect(current.code).toBe(modified);
      await click(language === 'js' ? '[DSL 规则]' : '[JS 规则]');
      expect(current.code).toBe(modified);
      expect(view.state.doc.toString()).toBe(modified);
      expect(container.querySelector('.cm-editor')).toBe(editorDom);
    } finally { await act(() => root.unmount()); window.close(); }
  });
});
