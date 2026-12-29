// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { FrameSnapshot, GroupSpec } from '../src/engine/types';
import { DEFAULT_GROUPS, GROUP_PALETTE } from '../src/engine/types';
import { GroupPanel } from '../src/components/GroupPanel';
import { TopBar } from '../src/components/TopBar';
import { MetricsPanel } from '../src/components/MetricsPanel';
import { RuleWorkbench, NEW_DSL_RULE_CODE, NEW_DSL_COLOR_RULE_CODE } from '../src/components/RuleWorkbench';
import { defaultWorkspace, parseWorkspace, WORKSPACE_KEY } from '../src/workspace';
import { parseRuleGroupFile, serializeRuleGroupFile } from '../src/presets/ruleGroupFile';
import { PRESETS } from '../src/presets/presets';
import { SimulationWorld } from '../src/engine/world';
import App from '../src/App';

vi.mock('../src/components/CodeEditor', async original => ({
  ...await original<typeof import('../src/components/CodeEditor')>(),
  CodeEditor: ({ value }: { value: string }) => createElement('pre', { 'data-testid': 'rule-source' }, value),
}));
vi.mock('../src/components/ViewportCanvas', () => ({
  ViewportCanvas: ({ snapshot }: { snapshot: FrameSnapshot | null }) => createElement('div', {
    'data-testid': 'live-frame', 'data-tick': snapshot?.tick, 'data-count': snapshot?.count,
    'data-colors': JSON.stringify(Array.from(snapshot?.colors ?? [])),
    'data-positions': JSON.stringify(Array.from(snapshot?.positions ?? [])),
  }),
}));
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let saved: Map<string, string>;
beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.stubGlobal('Worker', undefined);
  saved = new Map(); vi.stubGlobal('localStorage', { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;
const click = async (label: string) => { await act(() => button(label).click()); };
function inputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true }));
}
async function importRaw(raw: string) {
  const input = host.querySelector<HTMLInputElement>('[aria-label="规则群文件"]')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [{ text: async () => raw }] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); await Promise.resolve(); });
}

describe('dynamic group panel', () => {
  it('edits live colors and ratios, displays exact allocations and enforces 1..8 groups', async () => {
    let latest = DEFAULT_GROUPS;
    function Harness() {
      const [groups, setGroups] = useState(DEFAULT_GROUPS.map(g => ({ ...g })));
      latest = groups;
      return createElement(GroupPanel, { groups, count: 11, onChange: setGroups });
    }
    await act(() => root.render(createElement(Harness)));
    expect(button('[- 减少分组]').disabled).toBe(true); expect(host.textContent).toContain('100% / 11');
    await click('[+ 新增分组]');
    const ratio = host.querySelector<HTMLInputElement>('[aria-label="G0 占比"]')!;
    await act(() => inputValue(ratio, '75'));
    expect(latest[0].ratio).toBe(75); expect(host.textContent).toContain('75% / 8'); expect(host.textContent).toContain('25% / 3');
    const picker = host.querySelector<HTMLInputElement>('[aria-label="G1 颜色"]')!;
    await act(() => inputValue(picker, '#112233')); expect(latest[1].color).toBe('#112233');
    await click('[均分占比]'); expect(host.textContent).toContain('50% / 6'); expect(host.textContent).toContain('50% / 5');
    for (let i = 2; i < 8; i++) await click('[+ 新增分组]');
    expect(latest).toHaveLength(8); expect(button('[+ 新增分组]').disabled).toBe(true);
    expect(host.querySelectorAll('input[type="color"]')).toHaveLength(8);
    for (let i = 8; i > 1; i--) await click('[- 减少分组]');
    expect(latest).toHaveLength(1); expect(button('[- 减少分组]').disabled).toBe(true);
  });
  it('shows equal widths and exact integer counts when all ratios are zero', () => {
    const groups = [0, 1, 2].map(i => ({ name: `G${i} 分组`, color: GROUP_PALETTE[i], ratio: 0 }));
    const html = renderToStaticMarkup(createElement(GroupPanel, { groups, count: 11, onChange: vi.fn() }));
    expect(html).toContain('33.3333% / 4'); expect(html).toContain('33.3333% / 3'); expect(html).not.toContain('NaN');
  });
});

describe('new workbench controls', () => {
  it('adds both rule kinds and renders only the active group chips with their colors', async () => {
    const w = defaultWorkspace(), add = vi.fn(), change = vi.fn();
    w.rules[0].scope.mode = 'groups';
    const groups: GroupSpec[] = GROUP_PALETTE.map((color, i) => ({ name: `G${i} 分组`, color, ratio: 1 }));
    await act(() => root.render(createElement(RuleWorkbench, { rules: w.rules, count: 1800, groups,
      selectedCount: 0, diagnostics: {}, paramSpecs: {}, onAddRule: add, onChangeRule: change,
      onDeleteRule: vi.fn(), onUpdateParams: vi.fn(), onRandomSelection: vi.fn(), onClearSelection: vi.fn() })));
    await click('[+ 新增运动规则]'); await click('[+ 新增颜色规则]'); expect(add.mock.calls).toEqual([['motion'], ['color']]);
    expect(host.querySelectorAll('.group-chip')).toHaveLength(8); expect(host.textContent).toContain('[G7]');
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="切换规则类型"]')!.click());
    expect(change).toHaveBeenLastCalledWith(w.rules[0].id, { kind: 'color' });
    await act(() => host.querySelectorAll<HTMLButtonElement>('.group-chip')[7].click());
    expect(change.mock.lastCall![1].scope.groupsMask).toBe(127);
  });
  it('selects layouts and configures a 1..60 Hz slider', async () => {
    const config = defaultWorkspace().config, change = vi.fn();
    await act(() => root.render(createElement(MetricsPanel, { config, snapshot: null, onConfig: change })));
    const layout = host.querySelector<HTMLSelectElement>('#world-layout')!;
    await act(() => { layout.value = 'dam'; layout.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(change).toHaveBeenLastCalledWith({ spawnLayout: 'dam' });
    const frequency = host.querySelector<HTMLInputElement>('#world-frequency')!;
    expect([frequency.min, frequency.max]).toEqual(['1', '60']);
    await act(() => inputValue(frequency, '12')); expect(change).toHaveBeenLastCalledWith({ ticksPerSecond: 12 });
  });
  it('shows extended counts, rule color mode, dynamic bounds and a clean invalid-file banner', async () => {
    const w = new SimulationWorld({ count: 2, initialSpeed: 0, colorMode: 'speed' }), onImport = vi.fn(), onConfig = vi.fn();
    w.store.velX.set([2, 8]);
    await act(() => root.render(createElement(TopBar, { config: w.getConfig(), snapshot: w.buildSnapshot(), playing: false,
      presetId: 'nearest8-cohesion', onConfig, onImport, onTogglePlaying: vi.fn(), onStep: vi.fn(), onReset: vi.fn(), onPreset: vi.fn(), onResetDefault: vi.fn() })));
    expect(host.textContent).toContain('量程 2 ~ 8');
    const counts = host.querySelector<HTMLSelectElement>('[aria-label="粒子数量"]')!;
    expect([...counts.options].map(o => Number(o.value))).toEqual([2, 600, 729, 1200, 1800, 3000, 4096, 5000, 8000, 16384, 32768, 65536]);
    await click('[规则着色]'); expect(onConfig).toHaveBeenLastCalledWith({ colorMode: 'rule' });
    const fileInput = host.querySelector<HTMLInputElement>('[type="file"]')!;
    expect(fileInput.accept).toBe('.json,.emergencing.json');
    const open = vi.spyOn(fileInput, 'click'); await click('[导入规则群]'); expect(open).toHaveBeenCalledOnce();
    await importRaw('{"schemaVersion":2}'); expect(onImport).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')!.textContent).toMatch(/^\[导入失败\]/);
    expect(host.textContent).not.toMatch(/[\u00B7\u2022\u2219\u30FB\u2027\u3002]/);
    await importRaw(serializeRuleGroupFile({ id: 'import-test', name: '导入测试' }, defaultWorkspace().config, []));
    expect(onImport).toHaveBeenCalledOnce(); expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});

describe('application import, export and paused display round trips', () => {
  it('adds native motion and color templates without switching an all-DSL workspace to JS', async () => {
    const w = defaultWorkspace();
    w.config.count = 12;
    w.rules = PRESETS.find(p => p.id === 'dsl-boids')!.rules;
    saved.set(WORKSPACE_KEY, JSON.stringify(w));
    await act(() => root.render(createElement(App)));
    await click('[暂停]');
    await click('[单步]');
    const frame = () => host.querySelector<HTMLElement>('[data-testid="live-frame"]')!;
    const positions = frame().dataset.positions;
    await click('[+ 新增运动规则]');
    await click('[+ 新增颜色规则]');
    const workspace = parseWorkspace(saved.get(WORKSPACE_KEY)!)!;
    expect(workspace.rules.slice(-2)).toMatchObject([
      { language: 'dsl', kind: 'motion', code: NEW_DSL_RULE_CODE },
      { language: 'dsl', kind: 'color', code: NEW_DSL_COLOR_RULE_CODE },
    ]);
    expect(workspace.config.colorMode).toBe('rule');
    expect(frame().dataset.tick).toBe('1');
    expect(frame().dataset.positions).toBe(positions);
  });

  it('creates usable DSL motion and color rules through the actual App while paused', async () => {
    const w = defaultWorkspace(); w.config.count = 12; saved.set(WORKSPACE_KEY, JSON.stringify(w));
    await act(() => root.render(createElement(App)));
    await click('[暂停]');
    const frame = () => host.querySelector<HTMLElement>('[data-testid="live-frame"]')!;
    const before = frame().dataset.positions;
    const toggleLastRule = async () => {
      const card = [...host.querySelectorAll('.rule-card')].at(-1)!;
      await act(() => [...card.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === '[DSL 规则]')!.click());
      return card;
    };
    await click('[+ 新增运动规则]');
    await toggleLastRule();
    expect(parseWorkspace(saved.get(WORKSPACE_KEY)!)!.rules.at(-1)).toMatchObject({ language: 'dsl', code: NEW_DSL_RULE_CODE, kind: 'motion' });
    await click('[+ 新增颜色规则]');
    const card = await toggleLastRule();
    expect(parseWorkspace(saved.get(WORKSPACE_KEY)!)!.rules.at(-1)).toMatchObject({ language: 'dsl', code: NEW_DSL_COLOR_RULE_CODE, kind: 'color' });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(frame().dataset.positions).toBe(before);
    expect(frame().dataset.tick).toBe('0');
    expect(button('[规则着色]').getAttribute('aria-pressed')).toBe('true');
    await act(() => [...card.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === '[查看编译 JS]')!.click());
    expect(card.querySelector('.compiled-preview pre')!.textContent).toContain('p.setRgb');
    await click('[单步]');
    expect(frame().dataset.tick).toBe('1');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps physics paused while updating display params and live groups, and exports the current rule group', async () => {
    const w = defaultWorkspace(); w.config.count = 12; saved.set(WORKSPACE_KEY, JSON.stringify(w));
    await act(() => root.render(createElement(App))); await click('[暂停]'); await click('[+ 新增颜色规则]');
    const frame = () => host.querySelector<HTMLElement>('[data-testid="live-frame"]')!;
    const before = frame().dataset.positions, colors = frame().dataset.colors;
    expect(button('[规则着色]').getAttribute('aria-pressed')).toBe('true'); expect(frame().dataset.tick).toBe('0');
    const gain = [...host.querySelectorAll<HTMLInputElement>('.parameter input')].find(input => input.id.endsWith('-gain'))!;
    await act(() => inputValue(gain, '0')); expect(frame().dataset.colors).not.toBe(colors);
    expect(frame().dataset.positions).toBe(before); expect(frame().dataset.tick).toBe('0');
    await click('[+ 新增分组]'); expect(frame().dataset.positions).toBe(before);
    const stored = parseWorkspace(saved.get(WORKSPACE_KEY)!)!;
    expect(stored.config.groups).toHaveLength(2); expect(stored.rules.at(-1)!.kind).toBe('color');
    let exported = '';
    vi.stubGlobal('Blob', class { constructor(parts: unknown[]) { exported = parts.join(''); } });
    const createUrl = vi.fn(() => 'blob:rule-group'), revoke = vi.fn();
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: createUrl, revokeObjectURL: revoke }));
    let filename = '';
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { filename = this.download; });
    await click('[导出规则群]'); expect(filename).toBe('boids-flocking.emergencing.json'); expect(createUrl).toHaveBeenCalledOnce();
    expect(parseRuleGroupFile(exported)).toMatchObject({ config: stored.config, rules: stored.rules });
    await act(() => vi.advanceTimersByTime(0)); expect(revoke).toHaveBeenCalledWith('blob:rule-group');
  });
  it('imports into custom presets, loads the exact lattice live, handles duplicate IDs and restores saved customs', async () => {
    const w = defaultWorkspace(); w.config.count = 8; saved.set(WORKSPACE_KEY, JSON.stringify(w));
    await act(() => root.render(createElement(App))); await click('[暂停]');
    const raw = serializeRuleGroupFile({ id: w.presetId, name: '自定义生命网格' }, { ...w.config, count: 729, spawnLayout: 'grid', ticksPerSecond: 12,
      bounds: { halfW: 270, halfH: 270, halfD: 270 } }, []);
    await importRaw(raw);
    const state = parseWorkspace(saved.get(WORKSPACE_KEY)!)!;
    expect(state.customPresets).toHaveLength(1); expect(state.presetId).toBe(`imported-${w.presetId}-1`);
    expect(state.config).toMatchObject({ count: 729, spawnLayout: 'grid', ticksPerSecond: 12 });
    expect(host.querySelector<HTMLElement>('[data-testid="live-frame"]')!.dataset.count).toBe('729');
    expect(host.querySelector<HTMLElement>('[data-testid="live-frame"]')!.dataset.tick).toBe('0');
    expect(button('[运行]')).toBeDefined(); expect(host.textContent).toContain('自定义生命网格');
    await importRaw(raw); expect(parseWorkspace(saved.get(WORKSPACE_KEY)!)!.customPresets).toHaveLength(2);
    await act(() => root.unmount()); root = createRoot(host); await act(() => root.render(createElement(App)));
    expect(host.querySelectorAll('[aria-label="预设方案"] option')).toHaveLength(PRESETS.length + 2);
    expect(host.querySelector<HTMLElement>('[data-testid="live-frame"]')!.dataset.count).toBe('729');
  });
});
