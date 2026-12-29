import { extractLineComments, validateRuleSource, parseJsSource } from './sourceValidation';
import { ParticleStore } from '../engine/particleStore';
import { SpatialHashGrid } from '../engine/spatialGrid';
import { VecPool } from '../engine/vecPool';
import { DEFAULT_GROUPS } from '../engine/types';
import type { RuleParamSpec, WorldConfig } from '../engine/types';
import { ParticleCursor, RuleContext } from './types';
import type { ExecutableRuleFn, ParamFn, RuleCompileResult, RuleCompilerPlugin } from './types';

export function conciseDiagnostic(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/[\u00b7\u2022\u2219\u30fb\u2027\u3002]/g, '/')
    .replace('[BUDGET] Loop iteration limit exceeded', '[BUDGET] 循环迭代次数超出上限')
    .replace(/\s+/g, ' ').slice(0, 240).replace(/[.\s]+$/, '') || '未知错误';
}
export function assertParam(key: string, defaultValue: number, min = -100, max = 100, step = 0.1): void {
  if (typeof key !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
    throw new Error('[PARAM] 参数名必须是 ASCII 标识符');
  }
  if (!Number.isFinite(defaultValue) || !Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(step) || min > max || step <= 0) {
    throw new Error('[PARAM] 默认值与边界须为有限数 / 下界不得大于上界 / 步长须为正数');
  }
}
export function validateParam(key: string, defaultValue: number, min = -100, max = 100, step = 0.1): RuleParamSpec {
  assertParam(key, defaultValue, min, max, step);
  return { key, defaultValue, min, max, step };
}

const guard = "if (++__ops > 50000) throw new Error('[BUDGET] Loop iteration limit exceeded');";
const numberLiteral = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
// A private frozen copy avoids rules accidentally modifying the host Math object.
const ruleMath = Object.freeze(Object.create(null, Object.getOwnPropertyDescriptors(Math))) as Math;

/** Local rule convenience isolation, not a security boundary for hostile JavaScript */
export class JsRuleCompiler implements RuleCompilerPlugin {
  readonly language = 'js' as const;
  compile(source: string): RuleCompileResult {
    const tree = parseJsSource(source);
    const valid = validateRuleSource(source, 'js', tree);
    if (!valid.ok) return { ok: false, params: [], errorLine: valid.line,
      error: valid.reason === 'non-ascii-code'
        ? '[ASCII ONLY] 第 ' + valid.line + ' 行包含非英文字符 / 规则代码与参数名请保持纯英文'
        : '[JS 语法错误] 第 ' + valid.line + ' 行: 注释包含禁用标点或控制字符' };
    const specs = new Map<string, RuleParamSpec>();
    const comments = new Map<string, string>();
    let errorLine: number | undefined;
    const collect: ParamFn = (key, def, min, max, step) => {
      const spec = validateParam(key, def, min, max, step);
      if (!specs.has(key)) {
        const comment = comments.get(key);
        specs.set(key, comment ? { ...spec, comment } : spec);
      }
      return def;
    };
    try {
      const { findParamComment } = extractLineComments(source, 'js', tree);
      const lineAt = (offset: number) => source.slice(0, offset).split(/\r\n?|\n/).length;
      const edits: { at: number; text: string }[] = [];
      // CodeMirror's JS tokenizer/parser handles comments, strings, regex literals,
      // template interpolations, nested statements, and all three for variants.
      tree.iterate({ enter(node) {
        const text = source.slice(node.from, node.to);
        const fail = (message: string): never => {
          errorLine = lineAt(node.from);
          throw new Error(message);
        };
        if (node.type.isError) fail('[SYNTAX] JavaScript 语法无效');
        if ((node.name === 'VariableName' || node.name === 'VariableDefinition') &&
          (text === 'eval' || text === '__ops' || /\\u/.test(text))) {
          fail('[SANDBOX] 不可使用保留标识符');
        }
        if (['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoStatement'].includes(node.name)) {
          const syntax = node.node;
          const body = node.name === 'DoStatement' ? syntax.firstChild?.nextSibling : syntax.lastChild;
          if (!body) return fail('[SYNTAX] 缺少循环体');
          if (body.name === 'Block') edits.push({ at: body.from + 1, text: guard });
          else {
            // Wrap single statements too, preserving continue, break, labels and else.
            edits.push({ at: body.from, text: '{' + guard });
            edits.push({ at: body.to, text: '}' });
          }
        }
        if (node.name === 'CallExpression' && node.node.firstChild?.name === 'VariableName' &&
          source.slice(node.node.firstChild.from, node.node.firstChild.to) === 'param') {
          const args = node.node.getChild('ArgList');
          const values: { name: string; text: string }[] = [];
          for (let child = args?.firstChild; child; child = child.nextSibling) {
            if (!['(', ')', ',', 'LineComment', 'BlockComment'].includes(child.name)) values.push({ name: child.name, text: source.slice(child.from, child.to) });
          }
          if (values[0]?.name === 'String') {
            // Only a parser-confirmed single literal is evaluated, never an expression.
            const key: string = new Function('"use strict"; return (' + values[0].text + ')')();
            if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) fail('[PARAM] 参数名必须是 ASCII 标识符');
            const comment = findParamComment(lineAt(node.from), lineAt(node.to));
            if (comment && !comments.has(key)) {
              comments.set(key, comment);
              const previous = specs.get(key);
              if (previous) previous.comment = comment;
            }
            const numbers = values.slice(1).map(v => v.text.replace(/\s/g, ''));
            if (numbers.length >= 1 && numbers.length <= 4 && numbers.every(n => numberLiteral.test(n))) {
              collect(key, Number(numbers[0]), numbers[1] === undefined ? undefined : Number(numbers[1]),
                numbers[2] === undefined ? undefined : Number(numbers[2]), numbers[3] === undefined ? undefined : Number(numbers[3]));
            }
          }
        }
      } });
      let instrumented = source;
      // Stable insertion order matters when nested unbraced loops share an endpoint.
      edits.sort((a, b) => b.at - a.at);
      for (const edit of edits) instrumented = instrumented.slice(0, edit.at) + edit.text + instrumented.slice(edit.at);
      // Strict mode disallows an eval formal parameter; reject eval identifiers above.
      // All omitted arguments after Math are explicitly shadowed as undefined.
      const fn = new Function('p', 'ctx', 'param', 'Math', 'window', 'self', 'globalThis', 'document',
        'fetch', 'XMLHttpRequest', 'WebSocket', 'Worker', 'postMessage', 'Function',
        '"use strict";\nlet __ops = 0;\n' + instrumented) as (...args: unknown[]) => void;
      const execute: ExecutableRuleFn = (p, ctx, param) => fn(p, ctx, param, ruleMath);
      const store = new ParticleStore(2), grid = new SpatialHashGrid(2), pool = new VecPool();
      const cursor = new ParticleCursor(store, pool), ctx = new RuleContext(store, grid, pool);
      for (const dim of [2, 3] as const) {
        const config: WorldConfig = { dim, count: 2, seed: 42, bounds: Object.freeze({ halfW: 320, halfH: 220, halfD: 220 }),
          boundary: 'wrap', dt: 1 / 60, damping: 0.04, maxSpeed: 180, initialSpeed: 0, cellSize: 45, colorMode: 'group', groups: DEFAULT_GROUPS, spawnLayout: 'random', ticksPerSecond: 60 };
        for (const count of [1, 2]) {
          store.resetSeeded(count, 42, dim, config.bounds, 0);
          store.posX.set([0, 1]); store.posY.fill(0); store.posZ.fill(0); store.selected[0] = count === 2 ? 1 : 0;
          grid.build(store, 45, dim, 'wrap', config.bounds);
          ctx.prepareGlobals(dim); cursor.bind(0, dim); ctx.bind(0, config, 0, 0); pool.reset();
          execute(cursor, ctx, collect);
        }
      }
      return { ok: true, params: [...specs.values()], execute };
    } catch (error) {
      return { ok: false, params: [], error: conciseDiagnostic(error), ...(errorLine ? { errorLine } : {}) };
    }
  }
}
