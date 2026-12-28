import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import ts from 'typescript';
import { NEW_RULE_CODE, API_EXAMPLES } from '../src/components/RuleWorkbench';
import { PARTICLE_COMPLETIONS } from '../src/components/CodeEditor';
import { JsRuleCompiler } from '../src/rules/jsCompiler';
import { DslRuleCompiler } from '../src/rules/dslCompiler';
import { PRESETS } from '../src/presets/presets';
import { parseRuleGroupFile } from '../src/presets/ruleGroupFile';
import { SimClient } from '../src/worker/simClient';

const root = resolve(import.meta.dirname, '..');
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? files(resolve(dir, entry.name)) : [resolve(dir, entry.name)]);
}
const sources = [resolve(root, 'index.html'), ...files(resolve(root, 'src'))];
const readme = readFileSync(resolve(root, 'README.md'), 'utf8');
function location(file: string, text: string, offset: number): string {
  return `${relative(root, file)}:${text.slice(0, offset).split('\n').length}`;
}

describe('UI copy compliance', () => {
  it('contains no forbidden separators or Chinese sentence stops anywhere in source', () => {
    const violations: string[] = [];
    for (const file of [resolve(root, 'README.md'), ...sources]) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/[\u00B7\u2022\u2219\u30FB\u2027\u3002]/gu)) {
        violations.push(location(file, text, match.index));
      }
    }
    expect(violations).toEqual([]);
  });

  it('has no sentence periods in JSX text, UI strings, titles or CSS content', () => {
    const violations: string[] = [];
    for (const file of sources) {
      const text = readFileSync(file, 'utf8');
      if (/\.tsx?$/.test(file)) {
        const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
        const visit = (node: ts.Node): void => {
          if ((ts.isJsxText(node) || ts.isStringLiteralLike(node) || ts.isTemplateTail(node)) && /\.\s*$/.test(node.text)) {
            violations.push(`${location(file, text, node.getStart(tree))}: ${node.text.trim()}`);
          }
          ts.forEachChild(node, visit);
        };
        visit(tree);
      } else {
        const pattern = file.endsWith('.css') ? /content:\s*['"]([^'"]*)['"]/g : />([^<>]+)</g;
        for (const match of text.matchAll(pattern)) {
          if (/\.\s*$/.test(match[1])) violations.push(location(file, text, match.index));
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it.each(PRESETS)('keeps code and identifiers ASCII but display copy Chinese in $id', preset => {
    for (const value of [preset.id, ...preset.rules.flatMap(r => [r.id, r.code])]) {
      expect(value).toMatch(/^[\x00-\x7F]+$/);
    }
    for (const value of [preset.name, preset.summary, ...preset.rules.map(r => r.name)]) {
      expect(value).toMatch(/[\u4e00-\u9fff]/u);
      expect(value).not.toMatch(/\.\s*$/);
    }
  });
  it.each(sources.filter(file => file.endsWith('.emergencing.json')))
    ('validates JSON rule-group copy and 7-bit rule code in %s', file => {
      const group = parseRuleGroupFile(readFileSync(file, 'utf8'))!;
      expect(group).not.toBeNull();
      const labels = [group.name, group.summary, ...(group.config.groups ?? []).map(g => g.name), ...group.rules.map(r => r.name)];
      for (const label of labels) {
        expect(label).toMatch(/[\u4e00-\u9fff]/u);
        expect(label).not.toMatch(/[\u00B7\u2022\u2219\u30FB\u2027\u3002]|\.\s*$/u);
      }
      for (const rule of group.rules) {
        expect(rule.code).toMatch(/^[\x00-\x7F]+$/);
        expect(Object.keys(rule.paramValues).every(key => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key))).toBe(true);
        const result = new JsRuleCompiler().compile(rule.code);
        expect(result.ok).toBe(true);
        for (const param of result.params) expect(param.key).toMatch(/^[a-zA-Z_][a-zA-Z0-9_]*$/);
      }
    });

  it('declares Chinese document language and the exact localized title', () => {
    const html = readFileSync(resolve(root, 'index.html'), 'utf8');
    expect(html).toContain('<html lang="zh-CN">');
    expect(html).toContain('<title>涌现分析器 // EMERGENCING 2D 3D</title>');
  });

  it.each(['TopBar', 'RuleWorkbench', 'CodeEditor', 'MetricsPanel', 'ViewportCanvas', 'ErrorBoundary'])
    ('contains Chinese display copy in %s', component => {
      expect(readFileSync(resolve(root, `src/components/${component}.tsx`), 'utf8')).toMatch(/[\u4e00-\u9fff]/u);
    });

  it('documents the workflow in Chinese with executable ASCII-only JavaScript examples', () => {
    expect(readme).toMatch(/[\u4e00-\u9fff]/u);
    for (const text of ['Node.js 20+', 'npm install', 'npm run dev', 'npm test', 'npm run build',
      'Shift + 左键拖拽', '[全部粒子]', '[指定分组]', '[框选子集]', '[ID 区间]', 'RuleCompilerPlugin', 'EmergenceDSL',
      '速度对齐序参量', '平均近邻数', '平均速率', '空间聚集指数']) expect(readme).toContain(text);
    const examples = [...readme.matchAll(/```js\r?\n([\s\S]*?)```/g)].map(match => match[1]);
    expect(examples.length).toBeGreaterThanOrEqual(4);
    for (const code of examples) {
      expect(code).toMatch(/^[\x00-\x7F]+$/);
      expect(new JsRuleCompiler().compile(code)).toMatchObject({ ok: true });
    }
  });

  it('documents executable ASCII-only DSL examples and the active language selector', () => {
    const examples=[...readme.matchAll(/```dsl\r?\n([\s\S]*?)```/g)].map(match=>match[1]);
    expect(examples.length).toBeGreaterThan(0);
    for(const code of examples) {
      expect(code).toMatch(/^[\x00-\x7F]+$/);
      expect(new DslRuleCompiler().compile(code)).toMatchObject({ok:true});
    }
    expect(readme).toContain('[DSL 规则]');
    expect(readme).not.toContain('DSL 预留插件');
  });

  it.each([NEW_RULE_CODE, API_EXAMPLES])('keeps all starter and API templates 7-bit ASCII', code => {
    expect(code).toMatch(/^[\x00-\x7F]+$/);
    expect(new JsRuleCompiler().compile(code).ok).toBe(true);
  });

  it('keeps completion labels and insertions ASCII with Chinese details', () => {
    for (const item of PARTICLE_COMPLETIONS) {
      expect(item.label).toMatch(/^[\x00-\x7F]+$/);
      if (item.apply !== undefined) {
        expect(typeof item.apply).toBe('string');
        expect(item.apply).toMatch(/^[\x00-\x7F]+$/);
      }
      expect(item.detail).toMatch(/[\u4e00-\u9fff]/u);
    }
  });

});

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
describe('SimClient UI integration round trips', () => {
  it('switches every real preset through 2D, 3D and back without invalid positions', () => {
    vi.stubGlobal('Worker', undefined);
    const client = new SimClient({ count: 32 });
    const ticks: number[] = [];
    const unsubscribe = client.subscribe(({ snapshot }) => ticks.push(snapshot.tick));
    try {
      for (const preset of PRESETS) {
        client.loadPreset(preset);
        expect(client.getState().rules.map(r => r.id)).toEqual(preset.rules.map(r => r.id));
        client.setConfig({ dim: 2 });
        client.stepOnce();
        client.setConfig({ dim: 3 });
        client.stepOnce();
        const volume = client.getState().snapshot!;
        expect(volume.dim).toBe(3);
        expect(volume.count).toBe(preset.config.count);
        expect(volume.positions.every(Number.isFinite)).toBe(true);
        expect(volume.positions.some((v, i) => i % 3 === 2 && Math.abs(v) > 1e-4)).toBe(true);
        expect(volume.diagnostics).toEqual({});
        client.setConfig({ dim: 2 });
        client.stepOnce();
        const flat = client.getState().snapshot!;
        expect(flat.dim).toBe(2);
        // Grid dimension changes rebuild the lattice, unlike random/dam unflattening
        expect(flat.tick).toBe(preset.config.spawnLayout === 'grid' ? 1 : 3);
        expect(flat.positions.every((v, i) => i % 3 !== 2 || v === 0)).toBe(true);
        expect(flat.diagnostics).toEqual({});
      }
      expect(ticks.length).toBeGreaterThan(15);
    } finally { unsubscribe(); client.dispose(); }
  });

  it('routes DSL diagnostics through the client, preserves source and recovers in JS', () => {
    vi.stubGlobal('Worker', undefined);
    const client = new SimClient({ count: 16 });
    try {
      client.loadPreset(PRESETS[0]);
      client.setConfig({ count: 16 });
      const rules = client.getState().rules;
      client.setRules(rules.map(rule => ({ ...rule, language: 'dsl' })));
      client.stepOnce();
      expect(client.getState().snapshot!.diagnostics[rules[0].id])
        .toMatch(/\[DSL (语法|名称|类型)错误\] 第 \d+ 行/);
      expect(client.getState().rules[0].code).toBe(rules[0].code);
      client.setRules(rules);
      client.stepOnce();
      expect(client.getState().snapshot!.diagnostics).toEqual({});
      expect(client.getState().paramSpecs[rules[0].id].length).toBeGreaterThan(0);
      client.setRules([{...rules[0],language:'dsl',code:'param gravity=-60 [-120 .. 0 : 1]\naccel.y+=gravity'}]);
      client.stepOnce();
      expect(client.getState().snapshot!.diagnostics).toEqual({});
      expect(client.getState().paramSpecs[rules[0].id]).toEqual([
        {key:'gravity',defaultValue:-60,min:-120,max:0,step:1},
      ]);
      client.setRules([]);
      client.stepOnce();
      expect(client.getState().rules).toEqual([]);
      expect(client.getState().paramSpecs).toEqual({});
    } finally { client.dispose(); }
  });
});
