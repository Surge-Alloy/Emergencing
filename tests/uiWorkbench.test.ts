import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CompletionContext } from '@codemirror/autocomplete';
import { EditorSelection, EditorState, Transaction } from '@codemirror/state';
import type { TransactionSpec } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import type { EditorView } from '@codemirror/view';
import App from '../src/App';
import { applyRuleKeymap, PARTICLE_COMPLETIONS, particleCompletions, syncEditorValue } from '../src/components/CodeEditor';
import { API_EXAMPLES, GROUP_COLORS, NEW_RULE_CODE } from '../src/components/RuleWorkbench';
import { SampleHistory, MetricsPanel } from '../src/components/MetricsPanel';
import { RuleWorkbench } from '../src/components/RuleWorkbench';
import { defaultWorkspace, parseWorkspace, randomSubset, readWorkspace, WORKSPACE_KEY } from '../src/workspace';
import { JsRuleCompiler } from '../src/rules/jsCompiler';
import { PRESETS } from '../src/presets/presets';
import { ParticleStore } from '../src/engine/particleStore';
import { encodeInstanceColors } from '../src/engine/metrics';

afterEach(() => { vi.unstubAllGlobals(); });
describe('editor API and shortcuts', () => {
  it('offers every documented particle API completion, with ASCII copy', () => {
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
      for (const text of [completion.label, completion.detail ?? '', String(completion.info ?? '')]) {
        expect(text).toMatch(/^[\x00-\x7F]*$/);
        expect(text).not.toMatch(/\.\s*$/);
      }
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
  it('clones defaults without mutating presets', () => {
    const workspace = defaultWorkspace();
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
      (w: ReturnType<typeof defaultWorkspace>) => { w.config.count = 16385; },
      (w: ReturnType<typeof defaultWorkspace>) => { w.rules[0].scope.groupsMask = 16; },
      (w: ReturnType<typeof defaultWorkspace>) => { w.rules[0].paramValues.bad = Infinity; },
      (w: ReturnType<typeof defaultWorkspace>) => { w.rules.push(structuredClone(w.rules[0])); },
      (w: ReturnType<typeof defaultWorkspace>) => { w.rules[0].code = '// \u4e2d'; },
    ];
    for (const corrupt of corruptions) { const value = defaultWorkspace(); corrupt(value); expect(parseWorkspace(JSON.stringify(value))).toBeNull(); }
  });
  it('rejects enum lookalikes, out-of-range IDs and non-ASCII or sentence-style names', () => {
    for (const [path, bad] of [
      [['config', 'boundary'], ['wrap']], [['config', 'colorMode'], ['group']],
      [['rules', 0, 'language'], ['js']], [['rules', 0, 'scope', 'mode'], ['all']],
      [['rules', 0, 'scope', 'rangeEnd'], 1800], [['rules', 0, 'scope', 'rangeStart'], 1],
      [['rules', 0, 'name'], '\u4e2d'], [['rules', 0, 'name'], 'Sentence.'],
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
    encodeInstanceColors(store, 'group', colors);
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
    for (const label of ['[EMERGENCING]', '[PAUSE]', '[2D]', '[3D]', '[RULE STACK]', '[API REF]', '[SELECT RANDOM 15%]', '[RESET DEFAULT]', 'POLARIZATION', 'MAX SPEED']) expect(html).toContain(label);
    expect(html).not.toMatch(/[\u00B7\u2022\u2219\u30FB\u2027\u3002]/u);
    expect(html).toContain('nearest8-cohesion');
  });
  it('renders an empty stack and worker diagnostics without losing selection helpers', () => {
    const html = renderToStaticMarkup(createElement(RuleWorkbench, { rules: [], count: 0, selectedCount: 0,
      diagnostics: { $worker: '[TIMEOUT] WORKER RESET / RULE DISABLED' }, paramSpecs: {}, onChangeRule: vi.fn(),
      onAddRule: vi.fn(), onDeleteRule: vi.fn(), onUpdateParams: vi.fn(), onRandomSelection: vi.fn(), onClearSelection: vi.fn() }));
    expect(html).toContain('[NO RULES]'); expect(html).toContain('role="alert"');
    expect(html).toContain('[TIMEOUT]'); expect(html).toContain('SELECTED SUBSET: 0');
  });
  it.each(['all', 'groups', 'selected', 'range'] as const)('renders %s scope controls from the real rule model', mode => {
    const rule = defaultWorkspace().rules[0];
    rule.scope.mode = mode;
    const html = renderToStaticMarkup(createElement(RuleWorkbench, { rules: [rule], count: 1800, selectedCount: 270,
      diagnostics: {}, paramSpecs: {}, onChangeRule: vi.fn(), onAddRule: vi.fn(), onDeleteRule: vi.fn(),
      onUpdateParams: vi.fn(), onRandomSelection: vi.fn(), onClearSelection: vi.fn() }));
    expect(html).toContain('SELECTED SUBSET: 270');
    expect(html).toContain('aria-pressed="true">[' + mode.toUpperCase() + ']');
    if (mode === 'groups') for (let group = 0; group < 4; group++) { expect(html).toContain('[G' + group + ']'); expect(html).toContain(GROUP_COLORS[group]); }
    if (mode === 'selected') expect(html).toContain('SHIFT+DRAG VIEWPORT');
    if (mode === 'range') { expect(html).toContain('START ID'); expect(html).toContain('END ID'); expect(html).toContain('max="1799"'); }
  });

  it('renders live parameter bounds, override values, defaults and compiler diagnostics', () => {
    const rule = defaultWorkspace().rules[0]; rule.language = 'dsl'; rule.paramValues.gain = 2.5;
    const html = renderToStaticMarkup(createElement(RuleWorkbench, { rules: [rule], count: 1800, selectedCount: 0,
      diagnostics: { [rule.id]: '[DSL] COMPILER RESERVED FOR PHASE 2 / SWITCH TO [JS]' },
      paramSpecs: { [rule.id]: [{ key: 'gain', defaultValue: 1, min: 0, max: 10, step: 0.1 }] },
      onChangeRule: vi.fn(), onAddRule: vi.fn(), onDeleteRule: vi.fn(), onUpdateParams: vi.fn(), onRandomSelection: vi.fn(), onClearSelection: vi.fn() }));
    for (const text of ['[gain]', '2.5', '[DEFAULT]', 'min="0"', 'max="10"', 'step="0.1"', 'role="alert"', '[DSL] COMPILER RESERVED']) expect(html).toContain(text);
    expect(rule.code).toBe(PRESETS[0].rules[0].code);
  });

  it('renders all four accessible sparkline canvases and bounded world sliders', () => {
    const html = renderToStaticMarkup(createElement(MetricsPanel, { config: defaultWorkspace().config, snapshot: null, onConfig: vi.fn() }));
    expect(html.match(/<canvas /g)).toHaveLength(4);
    expect(html).toContain('last 240 simulation samples'); expect(html).toContain('max="2.5"');
    expect(html).toContain('min="20"'); expect(html).toContain('max="400"'); expect(html).toContain('[RESEED]');
  });
});
