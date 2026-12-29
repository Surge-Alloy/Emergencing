// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompletionContext } from '@codemirror/autocomplete';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import App from '../src/App';
import { CodeEditor, dslCompletions } from '../src/components/CodeEditor';
import { TopBar } from '../src/components/TopBar';
import { DSL_EXAMPLES } from '../src/rules/dslExamples';
import { DslRuleCompiler } from '../src/rules/dslCompiler';
import { JsRuleCompiler } from '../src/rules/jsCompiler';
import { extractLineComments, sanitizeParamComment, stripRuleComments, validateRuleSource } from '../src/rules/sourceValidation';
import { PRESETS } from '../src/presets/presets';
import { parseRuleGroupFile, serializeRuleGroupFile } from '../src/presets/ruleGroupFile';
import { defaultWorkspace, parseWorkspace, WORKSPACE_KEY } from '../src/workspace';
import type { WorldConfig } from '../src/engine/types';

vi.mock('../src/components/ViewportCanvas', () => ({ ViewportCanvas: () => null }));
vi.mock('../src/components/MetricsPanel', () => ({ MetricsPanel: () => null }));

const compilers = { js: new JsRuleCompiler(), dsl: new DslRuleCompiler() };

describe('comment-aware sources', () => {
  it.each(['js', 'dsl'] as const)('validates mixed newlines and preserves offsets in %s', language => {
    const prefix = '// 中文\r\n/* 说明\n下一行 */\r';
    const source = prefix + 'let a = 1';
    expect(validateRuleSource(source, language)).toEqual({ ok: true });
    expect(stripRuleComments(source, language)).toBe(prefix.replace(/[^\n\r]/g, ' ') + 'let a = 1');
    for (const code of ['let 中 = 1', '"// 中"', "'/* 中 */'", "'\\'// 中'"]) {
      expect(validateRuleSource(prefix + code, language)).toEqual({ ok: false, reason: 'non-ascii-code', line: 4 });
    }
    for (const bad of '\u00b7\u2022\u2219\u30fb\u2027\u3002\x00\x08\x0b\x0c\x0e\x1f\x7f') {
      const invalid = prefix + '/* 合法\r坏' + bad + ' */';
      expect(validateRuleSource(invalid, language)).toEqual({ ok: false, reason: 'invalid-comment', line: 5 });
      expect(compilers[language].compile(invalid)).toMatchObject({ ok: false, errorLine: 5, error: expect.stringContaining('注释包含禁用标点或控制字符') });
    }
  });

  it('distinguishes JS regexes, template text and interpolation comments from DSL hashes', () => {
    expect(validateRuleSource('const s = \x60// 中\x60', 'js').ok).toBe(false);
    expect(validateRuleSource('const s = /[//]中/', 'js').ok).toBe(false);
    expect(validateRuleSource('const s = \x60\x24{/* 中文 */ 1}\x60;', 'js').ok).toBe(true);
    expect(validateRuleSource('# 中文', 'js').ok).toBe(false);
    expect(validateRuleSource('"# 中文"', 'dsl').ok).toBe(false);
    expect(stripRuleComments('const s = "/* not */";', 'js')).toBe('const s = "/* not */";');
  });

  it('sanitizes annotations and indexes precedence without crossing blank lines', () => {
    expect(sanitizeParamComment(' /*  说明\u00b7 \t 测试... */ ')).toBe('说明/ 测试');
    expect(sanitizeParamComment('// ...')).toBeUndefined();
    expect(sanitizeParamComment('# ' + '中'.repeat(150))).toHaveLength(120);
    const index = extractLineComments('# 上行\rparam a = 1 [ # 开始\r\n0 .. 2 : 1] // 结束\n# 文件头\n\nparam b = 1', 'dsl');
    expect(index.standaloneComments.get(1)).toBe('上行');
    expect(index.inlineComments.get(2)).toBe('开始');
    expect(index.findParamComment(2, 3)).toBe('结束');
    expect(index.findParamComment(2)).toBe('开始');
    expect(index.findParamComment(6)).toBeUndefined();
  });

  it.each(['js', 'dsl'] as const)('extracts multiline, standalone, inline and repeated %s parameters', language => {
    const code = [
      '/* 前置说明 */', "param('first', 1)", "param('second', 2) // 行尾说明",
      "param('third', 3) /* 块注释 */", 'param(', "'fourth', 4", ') // 结束行',
      "param('empty', 5)", "param('repeat', 6)", "param('repeat', 6) // 后补",
      "param('repeat', 6) // 不覆盖",
    ].join('\r');
    const result = compilers[language].compile(code);
    expect(result.ok, result.error).toBe(true);
    expect(result.params.map(p => p.comment)).toEqual(['前置说明', '行尾说明', '块注释', '结束行', undefined, '后补']);
    expect(result.params[4]).not.toHaveProperty('comment');
  });

  it('does not double count Windows newlines after JS comments or drop computed defaults', () => {
    const code = "// 标题\r\n\r\n// 系数\r\nconst k = param('k', 2 + 1);\r\nparam('a', 1); // 增量";
    expect(compilers.js.compile(code).params).toMatchObject([
      { key: 'a', comment: '增量' }, { key: 'k', defaultValue: 3, comment: '系数' },
    ]);
  });

  it('uses DSL declaration line spans and checks numeric compatibility separately', () => {
    const result = compilers.dsl.compile('# 搜索距离\nparam radius = 12\nparam gain = 1 [\n0 .. 2 : 0.1] # 增益');
    expect(result.params.map(p => p.comment)).toEqual(['搜索距离', '增益']);
    expect(compilers.dsl.compile("param('k', 1) # 次数\nparam('k', 2) # 次数").ok).toBe(false);
  });

  it.each(['js', 'dsl'] as const)('round trips %s comments in a group and a saved workspace', language => {
    const w = defaultWorkspace();
    const code = (language === 'dsl' ? '# 规则\n' : '') + "/* 说明 */\nparam('k', 1) // 调整";
    w.rules = [{ ...w.rules[0], language, code }];
    const raw = serializeRuleGroupFile({ id: 'saved', name: '注释测试' }, w.config, w.rules);
    w.customPresets.push(parseRuleGroupFile(raw)!);
    expect(w.customPresets[0].rules[0].code).toBe(code);
    expect(parseWorkspace(JSON.stringify(w))).toEqual(w);
    w.rules[0].code += '\n// 坏\u3002';
    expect(parseWorkspace(JSON.stringify(w))).toBeNull();
    expect(parseRuleGroupFile(JSON.stringify({ ...w.customPresets[0], rules: w.rules }))).toBeNull();
  });

  it('annotates every declaration in all fourteen groups and all guide examples', () => {
    expect(PRESETS).toHaveLength(14);
    const rules = [...PRESETS.flatMap(p => p.rules), ...DSL_EXAMPLES.map(example => ({ ...example, language: 'dsl' as const }))];
    for (const rule of rules) {
      const result = compilers[rule.language].compile(rule.code);
      expect(result.ok, rule.name + ': ' + result.error).toBe(true);
      const declarations = rule.code.split('\n').filter(line => /\bparam[ (]/.test(line));
      expect(result.params.length).toBe(declarations.length);
      declarations.forEach((line, i) => {
        expect(line).toMatch(rule.language === 'js' ? /^\s*const \w+ = param\(.+\); \/\/ / : /^param \w+ = .+ # /);
        expect(result.params[i].comment).toMatch(/[\u4e00-\u9fff]/);
        expect(line.endsWith(result.params[i].comment!)).toBe(true);
      });
    }
  });
});

function complete(doc: string) {
  return dslCompletions(new CompletionContext(EditorState.create({ doc }), doc.length, true))?.options;
}
describe('draft completion', () => {
  it.each(['pos', 'vel', 'bounds', 'mean_vel', 'center'])('completes %s as a vector', name => {
    expect(complete(name + '.')?.map(item => item.label)).toEqual(['x', 'y', 'z', 'len', 'len_sq', 'norm'].map(prop => name + '.' + prop));
  });
  it.each(['accel', 'force', 'vel_delta'])('limits %s to writable axes', name => {
    expect(complete(name + '.')?.map(item => item.label)).toEqual(['x', 'y', 'z'].map(prop => name + '.' + prop));
  });
  it.each(['vec(1, 2, 3)', 'limit(vel, 2)', 'group_center(0)', 'norm(pos)', 'cross(pos, vel)', 'pos', 'near.mean_pos', 'item.dir'])
    ('infers local vectors from %s', rhs => {
      expect(complete('let v = ' + rhs + '\nv.')?.map(item => item.label)).toEqual(['v.x', 'v.y', 'v.z', 'v.len', 'v.len_sq', 'v.norm']);
    });
  it('resolves sets and iterators while hiding closed scopes and commented declarations', () => {
    const code = 'param radius = 24\nlet close = within(radius)\n';
    expect(complete(code + 'close.')?.map(item => item.label)).toEqual(['close.count', 'close.mean_pos', 'close.mean_vel', 'close.separation']);
    expect(complete(code + 'for item in close {\n  item.')?.map(item => item.label)).toEqual(
      ['item.dist', 'item.dir', 'item.pos', 'item.vel', 'item.offset', 'item.group', 'item.id', 'item.mem[0]']);
    const options = complete(code + '# param ghost = 1\nlet tint = hsl(20, 1, 1)\nfor i in 0 .. 8 {\n')!;
    expect(options).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'radius', type: 'num', detail: '当前规则实时参数' }),
      expect.objectContaining({ label: 'close', type: 'neighbors' }),
      expect.objectContaining({ label: 'tint', type: 'color' }),
      expect.objectContaining({ label: 'i', type: 'num' }),
    ]));
    expect(options.some(item => item.label === 'ghost')).toBe(false);
    expect(complete(code + 'for item in close { }\nitem.')).toBeUndefined();
    expect(complete('let nb = 2\nnb.')).toBeUndefined();
    expect(complete('/* let fake = nearest(8) */\nfake.')).toBeUndefined();
  });
});

describe('live workbench and DSL dialogs', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('Worker', undefined);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(() => root.unmount());
    host.remove();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function mount() {
    const w = defaultWorkspace();
    w.config.count = 16;
    w.config.dim = 3;
    localStorage.setItem(WORKSPACE_KEY, JSON.stringify(w));
    await act(() => root.render(createElement(App)));
  }
  const saved = () => parseWorkspace(localStorage.getItem(WORKSPACE_KEY))!;
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => host.querySelector<T>(selector)!;
  const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;
  const click = (label: string) => act(() => button(label).click());
  const view = (selector = '.dsl-ide') => EditorView.findFromDOM(find(selector + ' .cm-editor'))!;
  const replace = (editor: EditorView, insert: string) => act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert } }));
  const input = (label: string, value: string) => act(() => {
    const node = find<HTMLInputElement>('[aria-label="' + label + '"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
  async function key(key: string, options: KeyboardEventInit = {}, target: EventTarget = window) {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...options });
    await act(() => { target.dispatchEvent(event); });
    return event;
  }

  it('clamps decorations in place and releases the editor ref', async () => {
    const editorRef = { current: null as EditorView | null };
    const render = (errorLine?: number) => act(() => root.render(createElement(CodeEditor, {
      language: 'dsl', value: 'first\nsecond', onChange: vi.fn(), onApply: vi.fn(), editorRef, errorLine,
    })));
    await render(99);
    const original = editorRef.current!;
    expect(find('.cm-dsl-error-line').textContent).toBe('second');
    await render(0);
    expect(editorRef.current).toBe(original);
    expect(find('.cm-dsl-error-line').textContent).toBe('first');
    await render();
    expect(find('.cm-dsl-error-line')).toBeNull();
    await act(() => root.render(null));
    expect(editorRef.current).toBeNull();
  });

  it('shows hot-tune descriptions above sliders and loads a filtered example into the IDE', async () => {
    await mount();
    const param = find('.parameters .parameter');
    expect(param.querySelector('.param-comment')!.textContent).toBe('近距离避让半径');
    expect(param.querySelector('.param-comment + input[type="range"]')).not.toBeNull();
    expect(find('.top-right-tools').textContent).toBe('[DSL IDE][DSL 使用指南]');
    await click('[DSL 使用指南]');
    expect(find('[role="dialog"]').getAttribute('aria-label')).toBe('EmergenceDSL 使用指南');
    expect(find('.guide-body').textContent).toContain('50000');
    await input('搜索 DSL 指南', '不存在的条目');
    expect(find('.guide-body').textContent).toContain('没有匹配');
    await input('搜索 DSL 指南', '旋涡场');
    expect(host.querySelectorAll('.guide-examples article')).toHaveLength(1);
    await click('[在 DSL IDE 中打开]');
    expect(find('[role="dialog"]').getAttribute('aria-label')).toBe('EmergenceDSL 网页 IDE');
    expect(view().state.doc.toString()).toBe(DSL_EXAMPLES[1].code);
    expect(find('.ide-inspector').textContent).toContain('[编译通过]');
    await key('Escape');
    expect(find('[role="dialog"]')).toBeNull();
    await click('[DSL 使用指南]');
    await key('Escape');
    expect(find('.dsl-guide')).toBeNull();
    await click('[DSL 使用指南]');
    await act(() => find('.dsl-backdrop').click());
    expect(find('.dsl-guide')).toBeNull();
    expect(saved().rules).toHaveLength(PRESETS[0].rules.length);
  });

  it('compiles a scratch rule, navigates diagnostics, inspects outputs and applies to a JS scene', async () => {
    await mount();
    await click('[DSL IDE]');
    const editor = view();
    const check = () => find('[aria-label="编译通过检查"]').textContent;
    expect(check()).toContain('[编译通过]');
    expect(find('#ide-output pre').textContent).toContain('@compute');
    await click('[JS 编译代码]');
    expect(find('#ide-output pre').textContent).toContain('__line');
    await click('[编译检查]');
    await replace(editor, '# 测试\nlet =');
    expect(check()).toContain('[编译未通过 / 第 2 行]');
    expect(find('.dsl-ide .cm-dsl-error-line').textContent).toBe('let =');
    expect(button('[应用到当前场景 / Ctrl+Enter]').disabled).toBe(true);
    await click('[跳转到第 2 行]');
    expect(editor.state.selection.main.head).toBe(editor.state.doc.line(2).from);
    expect(editor.hasFocus).toBe(true);
    const code = 'param pull = 12 [0 .. 40 : 1] # 下落加速度\naccel.y -= pull';
    await replace(editor, code);
    expect(view()).toBe(editor);
    expect(find('.dsl-ide .cm-dsl-error-line')).toBeNull();
    expect(find('.ide-inspector table').textContent).toContain('下落加速度');
    await input('IDE 规则名称', '向下加速');
    await click('[应用到当前场景 / Ctrl+Enter]');
    expect(saved().rules.at(-1)).toMatchObject({ name: '向下加速', kind: 'motion', language: 'dsl', code });
    expect(find('.ide-source footer').textContent).toContain('[已同步至场景]');
    expect(find('[aria-label="规则 向下加速"] .param-comment').textContent).toBe('下落加速度');
    await click('[关闭 IDE]');
    await click('[单步]');
    expect(find('.diagnostic')).toBeNull();
  });

  it('transfers a card draft, applies via the editor shortcut and keeps scope and ID', async () => {
    await mount();
    await click('[+ 新建场景]');
    const before = saved().rules[0];
    const card = view('.rule-card');
    await replace(card, 'let =');
    expect(find('.compile-row').textContent).toContain('[编译未通过 / 第 1 行]');
    expect(find('.rule-card .cm-dsl-error-line')).not.toBeNull();
    await click('[打开 DSL IDE]');
    expect(view().state.doc.toString()).toBe('let =');
    const code = 'param spin = 3 # 旋转\naccel.x += spin';
    await replace(view(), code);
    await key('Enter', { ctrlKey: true, code: 'Enter', keyCode: 13 }, view().contentDOM);
    expect(saved().rules[0]).toMatchObject({ code, id: before.id, scope: before.scope });
    expect(saved().rules).toHaveLength(2);
    expect(card.state.doc.toString()).toBe(code);
    expect(find('.compile-row').textContent).toContain('[编译通过 / 1 参数 / WGSL 就绪]');
    await click('[+ 新建颜色 DSL]');
    await click('[应用到当前场景 / Ctrl+Enter]');
    expect(saved().rules.at(-1)!.kind).toBe('color');
    const selector = find<HTMLSelectElement>('[aria-label="IDE 目标规则"]');
    await act(() => { selector.value = before.id; selector.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(view().state.doc.toString()).toBe(code);
  });

  it('inserts snippets and symbols at the selection, and retains a draft through the guide', async () => {
    await mount();
    await click('[DSL IDE]');
    await click('[+ 新建运动 DSL]');
    await replace(view(), '');
    for (const label of ['param 参数', 'within 邻域', 'nearest 最近邻', 'for 邻居循环', 'hsl 着色']) await click('[+ ' + label + ']');
    const code = view().state.doc.toString();
    expect(code).toContain('for item in within');
    expect(compilers.dsl.compile(code).ok).toBe(true);
    await click('[打开使用指南]');
    await click('[关闭指南]');
    expect(view().state.doc.toString()).toBe(code);
    await click('[符号补全表]');
    await input('搜索 DSL 符号', 'group_center');
    expect(host.querySelectorAll('.ide-symbols button')).toHaveLength(1);
    await act(() => find('.ide-symbols button').click());
    expect(view().state.doc.toString()).toBe('group_center' + code);
    await click('[触发代码补全]');
    expect(view().hasFocus).toBe(true);
  });

  it('starts independent scenes from the button and the capture shortcut, preserving dimension and count', async () => {
    await mount();
    await click('[单步]');
    expect(find('.telemetry').textContent).toContain('步数 1');
    await click('[+ 新建场景]');
    expect(find('.telemetry').textContent).toContain('步数 0');
    const first = saved();
    expect(first.presetId).toMatch(/^custom-scene-[a-z0-9]+-1$/);
    expect(first.config).toMatchObject({ dim: 3, count: 16, colorMode: 'rule', boundary: 'wrap', spawnLayout: 'random',
      ticksPerSecond: 60, renderStyle: 'glow', groups: [{ name: 'G0 主群', ratio: 100, color: '#38bdf8' }] });
    expect(first.rules.map(rule => rule.kind)).toEqual(['motion', 'color']);
    for (const rule of first.rules) {
      expect(rule.language).toBe('dsl');
      expect(compilers.dsl.compile(rule.code).ok).toBe(true);
    }
    await click('[单步]');
    const target = view('.rule-card').contentDOM;
    expect((await key('n', { ctrlKey: true, shiftKey: true }, target)).defaultPrevented).toBe(false);
    const event = await key('n', { ctrlKey: true }, target);
    expect(event.defaultPrevented).toBe(true);
    expect(find('.telemetry').textContent).toContain('步数 0');
    const next = saved();
    expect(next.presetId).not.toBe(first.presetId);
    expect(next.customPresets.map(p => p.name)).toEqual(['新建场景 #1', '新建场景 #2']);
    expect(find<HTMLSelectElement>('[aria-label="预设方案"]').value).toBe(next.presetId);
    expect(host.querySelectorAll('optgroup[label="自定义 / 导入方案"] option')).toHaveLength(2);
    expect((await key('N', { metaKey: true })).defaultPrevented).toBe(true);
    expect(saved().customPresets).toHaveLength(3);
  });

  it('commits arbitrary counts on Enter, blur and click, clamps and follows external changes', async () => {
    const changed = vi.fn();
    function Counts() {
      const [config, setConfig] = useState(defaultWorkspace().config);
      return createElement(TopBar, { config, playing: false, snapshot: null, presetId: PRESETS[0].id,
        onConfig: (patch: Partial<WorldConfig>) => { changed(patch); setConfig({ ...config, ...patch }); },
        onTogglePlaying: vi.fn(), onStep: vi.fn(), onReset: vi.fn(), onPreset: vi.fn(), onResetDefault: vi.fn() });
    }
    await act(() => root.render(createElement(Counts)));
    const count = find<HTMLInputElement>('[aria-label="自定义粒子数量"]');
    const select = find<HTMLSelectElement>('[aria-label="粒子数量"]');
    const type = (value: string) => input('自定义粒子数量', value);
    for (const [value, expected] of [['2500', '2500'], ['0', '1'], ['99999', '65536']]) {
      await type(value);
      await key('Enter', {}, count);
      expect(count.value).toBe(expected);
      expect(select.value).toBe(expected);
    }
    await act(() => count.focus());
    await type('2500.6');
    await act(() => count.blur());
    expect(select.value).toBe('2501');
    await type('777');
    await click('[设定]');
    expect(select.value).toBe('777');
    await type('23');
    await key('Escape', {}, count);
    expect(count.value).toBe('777');
    await type('');
    await key('Enter', {}, count);
    expect(count.value).toBe('777');
    expect(changed).toHaveBeenCalledTimes(5);
    await act(() => { select.value = '600'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(count.value).toBe('600');
  });
});
