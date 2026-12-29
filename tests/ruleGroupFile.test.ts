import { describe, expect, it } from 'vitest';
import { DEFAULT_GROUPS, GROUP_PALETTE } from '../src/engine/types';
import { defaultWorkspace, parseWorkspace } from '../src/workspace';
import { parseRuleGroupFile, serializeRuleGroupFile, type RuleGroupFile } from '../src/presets/ruleGroupFile';

const file = (): RuleGroupFile => ({ schemaVersion: 1, id: 'custom-swarm', name: '自定义规则群', summary: '双阶段流体 / 颜色输出',
  config: defaultWorkspace().config, rules: defaultWorkspace().rules });
const parse = (value: unknown) => parseRuleGroupFile(JSON.stringify(value));
describe('versioned rule group serialization', () => {
  it('round trips clean two-space JSON with all config fields, scopes and kinds', () => {
    const f = file(); f.config.colorMode = 'rule'; f.config.spawnLayout = 'dam'; f.config.ticksPerSecond = 12;
    f.config.groups = GROUP_PALETTE.map((color, i) => ({ name: `G${i} 中文组名`, color, ratio: i }));
    f.rules = ['all', 'groups', 'range', 'selected'].map((mode, i) => ({ ...f.rules[0], id: `rule-${i}`, kind: i === 3 ? 'color' : 'motion',
      scope: { mode: mode as 'all', groupsMask: 255, rangeStart: 0, rangeEnd: 100 }, paramValues: { gain: 2.5 } }));
    const raw = serializeRuleGroupFile(f, { ...defaultWorkspace().config, ...f.config }, f.rules);
    expect(raw).toBe(JSON.stringify(f, null, 2)); expect(raw).toContain('\n  "schemaVersion": 1'); expect(parseRuleGroupFile(raw)).toEqual(f);
  });
  it('generates an ASCII ID and an empty summary when omitted', () => {
    const w = defaultWorkspace(), parsed = parseRuleGroupFile(serializeRuleGroupFile({ name: '新规则群' }, w.config, []))!;
    expect(parsed.id).toMatch(/^[\x00-\x7F]+$/); expect(parsed.summary).toBe(''); expect(parsed.rules).toEqual([]);
  });
  it.each([{}, { colorMode: 'rule' }, { spawnLayout: 'grid', ticksPerSecond: 120 }, { groups: DEFAULT_GROUPS }, { count: 0 }])
    ('accepts a validated partial config %j', config => {
      expect(parse({ ...file(), config, rules: [] })).not.toBeNull();
    });
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('accepts exactly %i valid groups including zero ratios', length => {
    const f = file(); f.config.groups = GROUP_PALETTE.slice(0, length).map((color, i) => ({ name: `G${i} 主群`, color, ratio: 0 }));
    expect(parse(f)).toEqual(f);
  });
  it.each(['{', 'null', '[]', '{}', 'true', '42'])('rejects malformed data %s', raw => expect(parseRuleGroupFile(raw)).toBeNull());
  const invalid = [
    (f: RuleGroupFile) => { (f as unknown as { schemaVersion: unknown }).schemaVersion = '1'; },
    (f: RuleGroupFile) => { (f as unknown as { schemaVersion: unknown }).schemaVersion = 2; },
    (f: RuleGroupFile) => { f.id = ''; }, (f: RuleGroupFile) => { f.id = '中文'; },
    (f: RuleGroupFile) => { f.name = '名称.'; }, (f: RuleGroupFile) => { f.summary = '摘要\u2022内容'; },
    (f: RuleGroupFile) => { f.rules[0].name = '规则\u3002'; },
    (f: RuleGroupFile) => { f.rules[0].code = 'const 中文 = 1;'; },
    (f: RuleGroupFile) => { f.rules[0].paramValues = { 中文: 1 }; },
    (f: RuleGroupFile) => { f.rules[0].paramValues = { gain: NaN }; },
    (f: RuleGroupFile) => { f.rules[0].scope.groupsMask = 256; },
    (f: RuleGroupFile) => { f.rules[0].scope.groupsMask = -1; },
    (f: RuleGroupFile) => { f.rules[0].scope.groupsMask = 1.5; },
    (f: RuleGroupFile) => { f.rules[0].scope.rangeEnd = 1800; },
    (f: RuleGroupFile) => { f.rules[0].scope.rangeStart = 1; },
    (f: RuleGroupFile) => { (f.rules[0].scope as unknown as { mode: unknown }).mode = ['all']; },
    (f: RuleGroupFile) => { (f.rules[0] as unknown as { kind: unknown }).kind = 'paint'; },
    (f: RuleGroupFile) => { f.rules.push(structuredClone(f.rules[0])); },
    (f: RuleGroupFile) => { f.config.groups = []; },
    (f: RuleGroupFile) => { f.config.groups = Array(9).fill(DEFAULT_GROUPS[0]); },
    (f: RuleGroupFile) => { f.config.groups = [{ ...DEFAULT_GROUPS[0], name: '分组\u00B7标题' }]; },
    (f: RuleGroupFile) => { f.config.groups = [{ ...DEFAULT_GROUPS[0], ratio: -1 }]; },
    (f: RuleGroupFile) => { f.config.groups = [{ ...DEFAULT_GROUPS[0], ratio: Infinity }]; },
    (f: RuleGroupFile) => { f.config.groups = [{ ...DEFAULT_GROUPS[0], color: '#abc' }]; },
    (f: RuleGroupFile) => { (f.config as unknown as { colorMode: unknown }).colorMode = ['rule']; },
    (f: RuleGroupFile) => { (f.config as unknown as { spawnLayout: unknown }).spawnLayout = 'broken'; },
    (f: RuleGroupFile) => { f.config.ticksPerSecond = 0; }, (f: RuleGroupFile) => { f.config.ticksPerSecond = 121; },
    (f: RuleGroupFile) => { f.config.ticksPerSecond = NaN; },
    (f: RuleGroupFile) => { f.config.count = 65537; }, (f: RuleGroupFile) => { f.config.dt = 0; },
    (f: RuleGroupFile) => { f.config.damping = -1; },
    (f: RuleGroupFile) => { f.config.dim = 3; f.config.bounds = { halfW: 10, halfH: 10, halfD: 0 }; },
  ];
  it.each(invalid.map((mutate, i) => ({ mutate, i })))('rejects invalid file field case $i', ({ mutate }) => {
    const value = file(); mutate(value); expect(parse(value)).toBeNull();
  });
  it('rejects non-ASCII export data rather than creating an unreadable rule group', () => {
    const w = defaultWorkspace(); w.rules[0].code = 'const 中文 = 1;';
    expect(() => serializeRuleGroupFile({ name: '导出测试' }, w.config, w.rules)).toThrow();
  });
  it('restores custom preset selection and rejects invalid or colliding custom presets', () => {
    const w = defaultWorkspace(), custom = file(); w.customPresets = [custom]; w.presetId = custom.id;
    expect(parseWorkspace(JSON.stringify(w))).toEqual(w);
    custom.config.ticksPerSecond = 500; expect(parseWorkspace(JSON.stringify(w))).toBeNull();
    custom.config.ticksPerSecond = 12; custom.id = defaultWorkspace().presetId; expect(parseWorkspace(JSON.stringify(w))).toBeNull();
  });
});
