import { useEffect, useRef } from 'react';
import { EditorView, keymap } from '@codemirror/view';
import { EditorSelection, Prec, Transaction } from '@codemirror/state';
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
  ...properties('p', ['x', 'y', 'z', 'vx', 'vy', 'vz', 'pos', 'vel', 'speed', 'mass', 'group', 'selected', 'id'], 'Snapshot readout'),
  ...methods('p', {
    addForce: '(fx, fy, fz = 0)', addForceVec: '(vec, scale = 1)',
    addAccel: '(ax, ay, az = 0)', addAccelVec: '(vec, scale = 1)', addVel: '(vx, vy, vz = 0)',
    steerToward: '(target, gain = 1, maxAccel = 80)', steerVelocity: '(velocity, gain = 1, maxAccel = 80)',
    repelFrom: '(target, strength = 50, minDist = 2)', damp: '(rate)', getMem: '(slot)', setMem: '(slot, value)',
  }),
  ...methods('ctx', { nearest: '(k, maxRadius = 120, mask = 15)', within: '(radius, maxCount = 48, mask = 15)',
    vec: '(x, y, z = 0)', rand: 'Deterministic random [0, 1)' }),
  ...properties('ctx', ['dt', 'time', 'tick', 'dim', 'count', 'bounds', 'G0', 'G1', 'G2', 'G3', 'ALL'], 'World readout'),
  ...properties('nb', ['count'], 'Neighbor count'),
  ...methods('nb', { meanPos: '() / minimum-image centroid', meanVel: '() / mean velocity',
    separationVec: '(comfortDist = 12)', dist: '(i)', group: '(i)', dirTo: '(i)', id: '(i)',
    x: '(i)', y: '(i)', z: '(i)', vx: '(i)', vy: '(i)', vz: '(i)' }),
  { label: 'param', type: 'function', detail: 'Live numeric parameter', apply: "param('gain', 1.0, 0, 10, 0.1)" },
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
        autocompletion({ override: [particleCompletions] }),
        applyRuleKeymap(() => callbacks.current.onApply()),
        EditorView.updateListener.of(update => {
          if (update.docChanged && !syncing.current) callbacks.current.onChange(update.state.doc.toString());
        }),
        EditorView.contentAttributes.of({ 'aria-label': 'Particle rule source', spellcheck: 'false' }),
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
