import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import ts from 'typescript';
import { PRESETS } from '../src/presets/presets';
import { SimClient } from '../src/worker/simClient';

const root = resolve(import.meta.dirname, '..');
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? files(resolve(dir, entry.name)) : /\.(ts|tsx|css)$/.test(entry.name) ? [resolve(dir, entry.name)] : []);
}
const sources = [resolve(root, 'index.html'), ...files(resolve(root, 'src'))];
function location(file: string, text: string, offset: number): string {
  return `${relative(root, file)}:${text.slice(0, offset).split('\n').length}`;
}

describe('UI copy compliance', () => {
  it('contains no forbidden separators or Chinese sentence stops anywhere in source', () => {
    const violations: string[] = [];
    for (const file of sources) {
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

  it.each(PRESETS)('keeps every identifier, summary and rule ASCII in $id', preset => {
    for (const value of [preset.id, preset.name, preset.summary, ...preset.rules.flatMap(r => [r.id, r.name, r.code])]) {
      expect(value).toMatch(/^[\x00-\x7F]+$/);
    }
    for (const value of [preset.name, preset.summary, ...preset.rules.map(r => r.name)]) expect(value).not.toMatch(/\.\s*$/);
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
        expect(flat.tick).toBe(3);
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
        .toBe('[DSL] COMPILER RESERVED FOR PHASE 2 / SWITCH TO [JS]');
      expect(client.getState().rules[0].code).toBe(rules[0].code);
      client.setRules(rules);
      client.stepOnce();
      expect(client.getState().snapshot!.diagnostics).toEqual({});
      expect(client.getState().paramSpecs[rules[0].id].length).toBeGreaterThan(0);
      client.setRules([]);
      client.stepOnce();
      expect(client.getState().rules).toEqual([]);
      expect(client.getState().paramSpecs).toEqual({});
    } finally { client.dispose(); }
  });
});
