import { extractLineComments, validateRuleSource } from './sourceValidation';
import { WgslGenerator } from './wgslCodegen';
import { ParticleStore } from '../engine/particleStore';
import { SpatialHashGrid } from '../engine/spatialGrid';
import { DEFAULT_GROUPS, type RuleParamSpec, type WorldConfig } from '../engine/types';
import { VecPool } from '../engine/vecPool';
import { conciseDiagnostic, validateParam } from './jsCompiler';
import { ParticleCursor, RuleContext, type ExecutableRuleFn, type RuleCompileResult, type RuleCompilerPlugin } from './types';

export type DslType = 'num' | 'vec3' | 'bool' | 'neighbors' | 'neighbor' | 'color';
type Token = { text: string; line: number; kind: 'id' | 'num' | 'string' | 'symbol' | 'end' };
export type Binding = { type: DslType; parts: string[]; mutable: boolean; neighborKind?: 'within' | 'nearest' };
export type Expr = { type: DslType; op: string; args: Expr[]; line: number; value?: string; binding?: Binding };
const DOT = String.fromCharCode(46), RANGE = DOT + DOT;
const axes = ['x', 'y', 'z'];
const loopGuard = "if (++__ops > 50000) throw new Error('[BUDGET] 循环次数超出单步上限');";
const actions: Record<string, [string, DslType[], number]> = {
  steer: ['steerToward', ['vec3', 'num', 'num'], 1], align: ['steerVelocity', ['vec3', 'num', 'num'], 1],
  repel: ['repelFrom', ['vec3', 'num', 'num'], 1], damp: ['damp', ['num'], 1],
  set_rgb: ['setRgb', ['num', 'num', 'num'], 3], set_color: ['setColor', ['num', 'num', 'num'], 3],
  set_hsl: ['setHsl', ['num', 'num', 'num'], 3], set_scale: ['setScale', ['num'], 1],
};
const scalarFunctions: Record<string, [number, number]> = {
  abs: [1, 1], sqrt: [1, 1], sin: [1, 1], cos: [1, 1], tan: [1, 1], atan2: [2, 2],
  min: [2, 2], max: [2, 2], clamp: [3, 3], floor: [1, 1], ceil: [1, 1], round: [1, 1],
  pow: [2, 2], exp: [1, 1], hypot: [2, 3], smoothstep: [3, 3],
};
const functions = new Set([...Object.keys(actions), ...Object.keys(scalarFunctions), 'param', 'vec', 'rgb', 'color01', 'hsl',
  'len', 'len_sq', 'dist', 'norm', 'limit', 'dot', 'cross', 'group_center', 'rand', 'lerp', 'nearest', 'within']);
const particleNumbers = new Set(['x', 'y', 'z', 'vx', 'vy', 'vz', 'speed', 'mass', 'id', 'group']);
const worldNumbers = new Set(['dt', 'time', 'tick', 'dim', 'count', 'pitch', 'half_w', 'half_h', 'half_d',
  'G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'ALL']);
const envVectors = new Set(['pos', 'vel', 'center', 'mean_vel', 'bounds']);
const outputs = new Set(['accel', 'force', 'vel_delta', 'color', 'scale']);
const reserved = new Set([...functions, ...particleNumbers, ...worldNumbers, ...envVectors, ...outputs,
  'selected', 'is_selected', 'mem', 'let', 'for', 'in', 'if', 'else', 'break', 'continue', 'true', 'false', 'and', 'or', 'not', 'step']);
class DslError extends Error {
  constructor(readonly line: number, category: string, message: string) { super(`[DSL ${category}] 第 ${line} 行: ${message}`); }
}
function fail(line: number, message: string, category = '语法错误'): never { throw new DslError(line, category, message); }

/** Only this lexer sees source text, no user text is interpolated as JavaScript */
function tokenize(source: string): Token[] {
  const out: Token[] = [];
  let i = 0, line = 1, depth = 0;
  const newline = () => { if (!depth) out.push({ text: '\n', kind: 'symbol', line }); line++; };
  while (i < source.length) {
    const c = source[i];
    if (c === '\r' || c === '\n') { if (c === '\r' && source[i + 1] === '\n') i++; i++; newline(); continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '#' || source.startsWith('//', i)) { while (i < source.length && !/[\r\n]/.test(source[i])) i++; continue; }
    if (source.startsWith('/*', i)) {
      const start = line; i += 2;
      while (i < source.length && !source.startsWith('*/', i)) {
        if (source[i] === '\r' || source[i] === '\n') {
          if (source[i] === '\r' && source[i + 1] === '\n') i++;
          newline();
        }
        i++;
      }
      if (i >= source.length) fail(start, '块注释缺少结束标记');
      i += 2; continue;
    }
    const number = source.slice(i).match(/^(?:\d+(?:\.(?!\.)\d*)?|\.\d+)(?:[eE][+-]?\d+)?/);
    if (number) {
      if (!Number.isFinite(Number(number[0]))) fail(line, '数字必须为有限数');
      out.push({ text: number[0], line, kind: 'num' }); i += number[0].length; continue;
    }
    const id = source.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_]*/);
    if (id) { out.push({ text: id[0], line, kind: 'id' }); i += id[0].length; continue; }
    if (c === '"' || c === "'") {
      i++; let text = '';
      while (i < source.length && source[i] !== c) {
        if (!/[a-zA-Z0-9_]/.test(source[i])) fail(line, '字符串仅可用于 ASCII 参数名');
        text += source[i++];
      }
      if (i >= source.length) fail(line, '字符串缺少结束引号');
      i++; out.push({ text, line, kind: 'string' });
      continue;
    }
    const pair = source.slice(i, i + 2);
    const text = [RANGE, '+=', '-=', '*=', '/=', '==', '!=', '<=', '>=', '&&', '||'].includes(pair) ? pair : c;
    if (!/^[+\-*/%|&<>=!?():;,{}\[\].]+$/.test(text)) fail(line, '无法识别的字符');
    if (text === '(' || text === '[') depth++;
    if (text === ')' || text === ']') depth = Math.max(0, depth - 1);
    out.push({ text, line, kind: 'symbol' }); i += text.length;
  }
  out.push({ text: '', kind: 'end', line }); return out;
}
const precedence: Record<string, number> = { or: 1, '||': 1, and: 2, '&&': 2, '|': 3, '&': 4,
  '==': 5, '!=': 5, '<': 6, '<=': 6, '>': 6, '>=': 6, '+': 7, '-': 7, '*': 8, '/': 8, '%': 8 };
const make = (type: DslType, op: string, line: number, args: Expr[] = [], value?: string): Expr => ({ type, op, line, args, value });

/** Typed recursive descent parser with lexically scoped, generated local names */
class Parser {
  private at = 0;
  private serial = 0;
  private loops = 0;
  private scopes: Map<string, Binding>[] = [new Map()];
  readonly params = new Map<string, { spec: RuleParamSpec; binding: Binding; line: number }>();
  readonly gen = new Generator();
  readonly wgsl = new WgslGenerator();
  constructor(private readonly tokens: Token[], private readonly comments: ReturnType<typeof extractLineComments>) {}
  private get token(): Token { return this.tokens[this.at]; }
  private is(text: string): boolean { return this.token.text === text; }
  private take(text: string): boolean { if (!this.is(text)) return false; this.at++; return true; }
  private expect(text: string): Token {
    const t = this.token;
    if (!this.take(text)) fail(t.line, `此处需要 ${text === '\n' ? '换行' : text || '语句结束'}`);
    return t;
  }
  private identifier(): Token {
    const t = this.token;
    if (t.kind !== 'id') fail(t.line, '此处需要变量名');
    this.at++; return t;
  }
  private separators(): void { while (this.take('\n') || this.take(';')) { /* Empty statements */ } }
  private newlines(): void { while (this.take('\n')) { /* Block layout */ } }
  private lookup(name: string): Binding | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) { const b = this.scopes[i].get(name); if (b) return b; }
  }
  private declare(t: Token, type: DslType, mutable: boolean): Binding {
    if (reserved.has(t.text) || this.scopes[this.scopes.length - 1].has(t.text) || /^__/.test(t.text)) fail(t.line, `变量名不可重复或占用保留名称 ${t.text}`);
    const name = `_l${this.serial++}`;
    const binding = { type, mutable, parts: type === 'vec3' ? axes.map(a => name + a) : type === 'color' ? [...axes.map(a => name + a), name + 'mode'] : [name] };
    this.scopes[this.scopes.length - 1].set(t.text, binding); return binding;
  }
  private type(expr: Expr, expected: DslType): void {
    this.read(expr);
    if (expr.type !== expected) fail(expr.line, `需要 ${expected} / 实际为 ${expr.type}`, '类型错误');
  }
  private read(expr: Expr): void {
    if (expr.op === 'output' || expr.op === 'outputPart') fail(expr.line, '输出目标仅可写入', '类型错误');
    for (const a of expr.args) this.read(a);
  }
  parse(): string {
    this.separators();
    while (this.token.kind !== 'end') { this.statement(); this.separators(); }
    const declarations = [...this.params.values()].flatMap(({ spec, binding, line }) => [
      `__line = ${line};`,
      `const ${binding.parts[0]} = param(${JSON.stringify(spec.key)}, ${spec.defaultValue}, ${spec.min}, ${spec.max}, ${spec.step});`,
    ]);
    const lines = ['let __ops = 0;', 'let __line = 1;', 'try {', ...declarations, ...this.gen.lines,
      '} catch (__error) {', '__error.dslLine = __line;', 'throw __error;', '}'];
    let indent = 0;
    return lines.map(line => {
      if (line.startsWith('}')) indent--;
      const formatted = '  '.repeat(indent) + line;
      if (line.endsWith('{')) indent++;
      return formatted;
    }).join('\n');
  }
  private statement(): void {
    const t = this.token;
    this.gen.line(`__line = ${t.line};`);
    if (this.take('let')) {
      const name = this.identifier(); this.expect('='); const value = this.expression(); this.read(value);
      if (value.type === 'neighbor') fail(name.line, '邻居绑定仅可用于邻居循环', '类型错误');
      const binding = this.declare(name, value.type, true);
      if (value.op === 'call' && (value.value === 'within' || value.value === 'nearest')) binding.neighborKind = value.value;
      const parts = this.gen.expr(value);
      this.wgsl.declare(binding, value);
      this.gen.line(`let ${binding.parts.map((p, i) => `${p} = ${parts[i]}`).join(', ')};`);
    } else if (this.is('param') && this.tokens[this.at + 1].text !== '(') {
      this.at++; if (this.scopes.length !== 1) fail(t.line, '参数声明仅可用于顶层');
      const name = this.identifier(); this.expect('='); const def = this.signedNumber();
      let min = Math.min(-100, def), max = Math.max(100, def), step = 0.1;
      if (this.take('[')) {
        min = this.signedNumber(); this.expect(RANGE); max = this.signedNumber();
        step = [def, min, max].every(Number.isInteger) && max - min >= 10 ? 1 : Number(((max - min) / 200).toPrecision(2)) || 0.01;
        if (this.take(':') || this.take('step')) step = this.signedNumber();
        this.expect(']');
      }
      this.addParam(name, t.line, def, min, max, step, false);
    } else if (this.take('if')) { this.ifStatement(); return; }
    else if (this.take('for')) { this.forStatement(t.line); return; }
    else if (this.take('break') || this.take('continue')) {
      if (!this.loops) fail(t.line, '跳转语句只能用于循环内');
      this.gen.line(t.text + ';'); this.wgsl.line(t.text + ';');
    } else if (Object.hasOwn(actions, t.text) && this.tokens[this.at + 1].text === '(') {
      this.at++; const args = this.arguments(), [, types, required] = actions[t.text];
      this.signature(t, args, types, required);
      this.gen.action(t.text, args); this.wgsl.action(t.text, args);
    } else {
      const lhs = this.expression();
      if (['=', '+=', '-=', '*=', '/='].includes(this.token.text)) {
        const op = this.token; this.at++; const rhs = this.expression(); this.read(rhs);
        this.assignment(lhs, op, rhs);
      } else {
        this.read(lhs);
        if (lhs.op !== 'param') fail(lhs.line, '此处需要赋值或动作语句');
      }
    }
    if (!['\n', ';', '}'].includes(this.token.text) && this.token.kind !== 'end') fail(this.token.line, '语句之间需要换行或分号');
  }
  private block(binding?: { token: Token; type: DslType; parts: string[]; neighborKind?: 'within' | 'nearest' }): void {
    this.newlines(); this.expect('{'); this.scopes.push(new Map());
    if (binding) {
      const local = this.declare(binding.token, binding.type, false);
      local.parts = binding.parts;
      local.neighborKind = binding.neighborKind;
    }
    this.separators();
    while (!this.is('}')) {
      if (this.token.kind === 'end') fail(this.token.line, '代码块缺少结束括号');
      this.statement(); this.separators();
    }
    this.expect('}'); this.scopes.pop();
  }
  private ifStatement(): void {
    const condition = this.expression(); this.type(condition, 'bool'); this.wgsl.condition(condition);
    this.gen.line(`if (${this.gen.expr(condition)[0]}) {`); this.block(); this.gen.line('}'); this.wgsl.line('}');
    const saved = this.at; this.newlines();
    if (this.take('else')) {
      this.gen.line('else {'); this.wgsl.line('else {'); this.newlines();
      if (this.take('if')) this.ifStatement(); else this.block();
      this.gen.line('}'); this.wgsl.line('}');
    } else this.at = saved;
  }
  private forStatement(line: number): void {
    const name = this.identifier(); this.expect('in'); const start = this.expression(); this.read(start);
    const label = this.gen.name('_i');
    let binding: { token: Token; type: DslType; parts: string[]; neighborKind?: 'within' | 'nearest' };
    if (this.take(RANGE)) {
      this.type(start, 'num'); const end = this.expression(); this.type(end, 'num');
      const a = this.gen.expr(start)[0], b = this.gen.scalar(`Math.trunc(${this.gen.expr(end)[0]})`);
      this.gen.line(`for (let ${label} = Math.trunc(${a}); ${label} < ${b}; ${label}++) {`);
      this.wgsl.range(label, start, end);
      binding = { token: name, type: 'num', parts: [label] };
    } else {
      this.type(start, 'neighbors'); const nb = this.gen.scalar(this.gen.expr(start)[0]);
      this.gen.line(`for (let ${label} = 0; ${label} < ${nb}.count; ${label}++) {`);
      this.wgsl.neighbors(label, nb, start);
      binding = { token: name, type: 'neighbor', parts: [nb, label], neighborKind: start.binding?.neighborKind };
    }
    this.gen.line(`__line = ${line};`); this.gen.line(loopGuard); this.loops++; this.block(binding); this.loops--; this.gen.line('}'); this.wgsl.line('}');
  }
  private signedNumber(): number {
    const sign = this.take('-') ? -1 : (this.take('+'), 1), t = this.token;
    if (t.kind !== 'num') fail(t.line, '参数值需要数字常量');
    this.at++; return sign * Number(t.text);
  }
  private addParam(t: Token, startLine: number, def: number, min = -100, max = 100, step = 0.1, compatible = true): Binding {
    let spec: RuleParamSpec;
    try { spec = validateParam(t.text, def, min, max, step); }
    catch (e) { fail(t.line, conciseDiagnostic(e), '参数错误'); }
    const comment = this.comments.findParamComment(startLine, this.tokens[this.at - 1].line);
    if (comment) spec.comment = comment;
    const old = this.params.get(t.text);
    if (old) {
      if (!compatible || old.spec.defaultValue !== def || old.spec.min !== min || old.spec.max !== max || old.spec.step !== step) {
        fail(t.line, '参数不可重复声明或使用不同规格', '参数错误');
      }
      if (comment && !old.spec.comment) old.spec.comment = comment;
      return old.binding;
    }
    if (this.params.size >= 32) fail(t.line, '每条规则最多支持 32 个参数', '参数错误');
    if (this.scopes.length !== 1 && this.lookup(t.text)) fail(t.line, '参数名与局部变量冲突', '参数错误');
    const saved = this.scopes; this.scopes = [saved[0]];
    const binding = this.declare(t, 'num', false); this.scopes = saved;
    this.params.set(t.text, { spec, binding, line: t.line }); return binding;
  }
  private assignment(lhs: Expr, op: Token, rhs: Expr): void {
    if (lhs.op === 'output' || lhs.op === 'outputPart') {
      const target = lhs.value!, component = lhs.op === 'outputPart';
      const base = component ? lhs.args[0].value! : target;
      if (base === 'color') {
        if (op.text !== '=' || !['color', 'vec3'].includes(rhs.type)) fail(op.line, '颜色目标需要颜色或向量赋值', '类型错误');
      } else {
        this.type(rhs, component || base === 'scale' ? 'num' : 'vec3');
        const allowed = base === 'scale' ? ['='] : component ? ['+=', '-='] : base === 'accel' ? ['=', '+=', '-='] : ['+=', '-='];
        if (!allowed.includes(op.text)) fail(op.line, '输出目标不支持此赋值运算', '类型错误');
      }
      this.wgsl.output(base, component ? target : undefined, op.text, rhs);
      this.gen.output(base, component ? target : undefined, op.text, rhs); return;
    }
    if (lhs.op === 'mem') {
      this.type(rhs, 'num'); if (op.text === '/=') fail(op.line, '粒子记忆不支持此赋值运算', '类型错误');
      this.wgsl.memory(lhs.args[0], op.text, rhs);
      this.gen.memory(lhs.args[0], op.text, rhs); return;
    }
    const binding = lhs.op === 'local' ? lhs.binding : lhs.op === 'component' && lhs.args[0].op === 'local' ? lhs.args[0].binding : undefined;
    if (!binding?.mutable) fail(lhs.line, '目标只读或不可赋值', '类型错误');
    const expected = ['*=', '/='].includes(op.text) ? 'num' : lhs.type;
    this.type(rhs, expected);
    if (op.text !== '=' && !['num', 'vec3'].includes(lhs.type)) fail(op.line, '此类型不支持复合赋值', '类型错误');
    this.wgsl.assign(lhs, op.text, rhs);
    const target = lhs.op === 'component' ? [binding.parts[axes.indexOf(lhs.value!)]] : binding.parts;
    const b = this.gen.expr(rhs).map(value => this.gen.scalar(value));
    for (let i = 0; i < target.length; i++) {
      const r = b[rhs.type === 'num' ? 0 : i];
      this.gen.line(op.text === '/=' ? `${target[i]} = (${r} === 0 || !Number.isFinite(${r}) ? 0 : ${target[i]} / ${r});` : `${target[i]} ${op.text} ${r};`);
    }
  }
  private expression(min = 0): Expr {
    let left = this.prefix();
    while (Object.hasOwn(precedence, this.token.text) && precedence[this.token.text] >= min) {
      const t = this.token; this.at++; const right = this.expression(precedence[t.text] + 1);
      left = this.binary(left, t, right);
    }
    if (min === 0 && this.take('?')) {
      this.type(left, 'bool'); const yes = this.expression(); this.expect(':'); const no = this.expression();
      this.read(yes); this.read(no);
      if (yes.type !== no.type || !['num', 'vec3', 'bool', 'color'].includes(yes.type)) fail(left.line, '条件分支需要相同的数值 / 向量 / 布尔 / 颜色类型', '类型错误');
      left = make(yes.type, 'ternary', left.line, [left, yes, no]);
    }
    return left;
  }
  private binary(a: Expr, token: Token, b: Expr): Expr {
    this.read(a); this.read(b); const op = token.text;
    let result: DslType | undefined;
    if (['and', 'or', '&&', '||'].includes(op)) {
      if (a.type === 'bool' && b.type === 'bool') result = 'bool';
    } else if (['==', '!='].includes(op)) {
      if (a.type === b.type && ['num', 'bool'].includes(a.type)) result = 'bool';
    } else if (['<', '<=', '>', '>='].includes(op)) {
      if (a.type === 'num' && b.type === 'num') result = 'bool';
    } else if (a.type === 'num' && b.type === 'num') result = 'num';
    else if (['+', '-', '*'].includes(op) && a.type === 'vec3' && b.type === 'vec3') result = 'vec3';
    else if (['*', '/'].includes(op) && a.type === 'vec3' && b.type === 'num') result = 'vec3';
    else if (op === '*' && a.type === 'num' && b.type === 'vec3') result = 'vec3';
    if (!result) fail(token.line, `运算 ${op} 不接受 ${a.type} 与 ${b.type}`, '类型错误');
    return make(result, 'binary', token.line, [a, b], op);
  }
  private prefix(): Expr {
    const t = this.token; let e: Expr;
    if (['-', '+', '!', 'not'].includes(t.text)) {
      this.at++; const a = this.prefix(); this.read(a);
      if (['!', 'not'].includes(t.text)) this.type(a, 'bool');
      else if (a.type !== 'num' && !(a.type === 'vec3' && t.text === '-')) fail(t.line, '一元运算的类型无效', '类型错误');
      return make(a.type, 'unary', t.line, [a], t.text === 'not' ? '!' : t.text);
    }
    if (this.take('(')) { e = this.expression(); this.expect(')'); }
    else if (t.kind === 'num' || ['true', 'false'].includes(t.text)) {
      this.at++; e = make(t.kind === 'num' ? 'num' : 'bool', 'literal', t.line, [], t.kind === 'num' ? String(Number(t.text)) : t.text);
    } else if (t.kind === 'id') {
      this.at++;
      if (this.is('(')) e = this.call(t);
      else if (t.text === 'mem') {
        this.expect('['); const slot = this.expression(); this.type(slot, 'num'); this.expect(']'); e = make('num', 'mem', t.line, [slot]);
      } else if (outputs.has(t.text)) e = make(t.text === 'color' ? 'color' : t.text === 'scale' ? 'num' : 'vec3', 'output', t.line, [], t.text);
      else {
        const binding = this.lookup(t.text);
        if (binding) e = { ...make(binding.type, 'local', t.line), binding };
        else if (particleNumbers.has(t.text) || worldNumbers.has(t.text)) e = make('num', 'env', t.line, [], t.text);
        else if (envVectors.has(t.text)) e = make('vec3', 'env', t.line, [], t.text);
        else if (['selected', 'is_selected'].includes(t.text)) e = make('bool', 'env', t.line, [], 'selected');
        else fail(t.line, `未知标识符 ${t.text}`, '名称错误');
      }
    } else fail(t.line, '此处需要表达式');
    while (this.take(DOT)) {
      const prop = this.identifier();
      if (e.op === 'output' && e.type === 'vec3' && axes.includes(prop.text)) {
        e = make('num', 'outputPart', prop.line, [e], prop.text); continue;
      }
      if (e.type === 'vec3') {
        if (axes.includes(prop.text)) e = make('num', 'component', prop.line, [e], prop.text);
        else if (['len', 'len_sq', 'norm'].includes(prop.text)) e = make(prop.text === 'norm' ? 'vec3' : 'num', 'call', prop.line, [e], prop.text);
        else fail(prop.line, `未知向量属性 ${prop.text}`, '类型错误');
      } else if (e.type === 'neighbors') {
        if (prop.text === 'count') e = make('num', 'count', prop.line, [e]);
        else if (['mean_pos', 'mean_vel', 'separation', 'sep'].includes(prop.text)) {
          const args = this.is('(') ? this.arguments() : [];
          this.signature(prop, args, prop.text.startsWith('mean_') ? [] : ['num'], 0);
          e = make('vec3', 'aggregate', prop.line, [e, ...args], prop.text);
        } else fail(prop.line, `未知邻居集属性 ${prop.text}`, '类型错误');
      } else if (e.type === 'neighbor') {
        if (prop.text === 'mem') {
          this.expect('['); const slot = this.expression(); this.type(slot, 'num'); this.expect(']');
          e = make('num', 'neighborMem', prop.line, [e, slot]);
        } else if (['id', 'group', 'dist', 'dir', 'pos', 'offset', 'vel'].includes(prop.text)) {
          e = make(['id', 'group', 'dist'].includes(prop.text) ? 'num' : 'vec3', 'neighborProp', prop.line, [e], prop.text);
        } else fail(prop.line, `未知邻居属性 ${prop.text}`, '类型错误');
      } else fail(prop.line, '此类型不支持属性访问', '类型错误');
    }
    return e;
  }
  private arguments(): Expr[] {
    this.expect('('); const args: Expr[] = [];
    if (!this.is(')')) { do { const a = this.expression(); this.read(a); args.push(a); } while (this.take(',')); }
    this.expect(')'); return args;
  }
  private signature(t: Token, args: Expr[], types: DslType[], required = types.length): void {
    if (args.length < required || args.length > types.length) fail(t.line, `函数 ${t.text} 的参数数量无效`, '类型错误');
    args.forEach((arg, i) => this.type(arg, types[i]));
  }
  private call(t: Token): Expr {
    if (t.text === 'param') {
      this.expect('('); const key = this.token;
      if (key.kind !== 'string') fail(key.line, '参数名需要 ASCII 字符串');
      this.at++; this.expect(','); const values = [this.signedNumber()];
      while (this.take(',')) values.push(this.signedNumber());
      this.expect(')'); if (values.length > 4) fail(t.line, '参数规格数量过多', '参数错误');
      const binding = this.addParam(key, t.line, values[0], values[1], values[2], values[3]);
      return { ...make('num', 'param', t.line), binding };
    }
    if (!functions.has(t.text) || Object.hasOwn(actions, t.text)) fail(t.line, `未知表达式函数 ${t.text}`, '名称错误');
    const args = this.arguments(); let type: DslType = 'num';
    if (Object.hasOwn(scalarFunctions, t.text)) {
      const [min, max] = scalarFunctions[t.text]; this.signature(t, args, Array(max).fill('num'), min);
    } else if (['vec', 'rgb', 'color01', 'hsl'].includes(t.text)) {
      this.signature(t, args, ['num', 'num', 'num'], t.text === 'vec' ? 2 : 3); type = t.text === 'vec' ? 'vec3' : 'color';
    } else if (['nearest', 'within'].includes(t.text)) { this.signature(t, args, ['num', 'num', 'num'], 1); type = 'neighbors'; }
    else if (['len', 'len_sq', 'norm'].includes(t.text)) { this.signature(t, args, ['vec3']); type = t.text === 'norm' ? 'vec3' : 'num'; }
    else if (['dot', 'cross', 'dist'].includes(t.text)) { this.signature(t, args, ['vec3', 'vec3']); type = t.text === 'cross' ? 'vec3' : 'num'; }
    else if (t.text === 'limit') { this.signature(t, args, ['vec3', 'num']); type = 'vec3'; }
    else if (t.text === 'group_center') { this.signature(t, args, ['num']); type = 'vec3'; }
    else if (t.text === 'rand') this.signature(t, args, []);
    else if (t.text === 'lerp') {
      if (args.length !== 3 || !['num', 'vec3'].includes(args[0].type) || args[0].type !== args[1].type) fail(t.line, '插值两端需要相同的数值或向量类型', '类型错误');
      this.type(args[2], 'num'); type = args[0].type;
    }
    return make(type, 'call', t.line, args, t.text);
  }
}
/** Scalar SSA-like temporaries keep vector expressions off the JS heap */
class Generator {
  readonly lines: string[] = [];
  private serial = 0;
  name(prefix = '_s'): string { return prefix + this.serial++; }
  line(code: string): void { this.lines.push(code); }
  scalar(code: string): string { const name = this.name(); this.line(`const ${name} = ${code};`); return name; }
  private vector(parts: string[]): string[] {
    const name = this.name('_v'), names = axes.map(a => name + a);
    this.line(`let ${names.map((n, i) => `${n} = ${parts[i] ?? '0'}`).join(', ')};`); return names;
  }
  private color(parts: string[], mode: string): string[] { return [...this.vector(parts), this.scalar(mode)]; }
  private budget(): void { this.line(loopGuard); }
  private divide(a: string, b: string): string { return `(${b} === 0 || !Number.isFinite(${b}) ? 0 : ${a} / ${b})`; }
  expr(e: Expr): string[] {
    if (e.op === 'literal') return [e.value!];
    if (e.op === 'local' || e.op === 'param') return e.binding!.parts;
    if (e.op === 'env') {
      const n = e.value!;
      if (particleNumbers.has(n) || n === 'selected') return [this.scalar(`p.${n}`)];
      if (worldNumbers.has(n)) {
        const field = n === 'pitch' ? 'gridPitch' : n;
        return [this.scalar(n.startsWith('half_') ? `ctx.bounds.half${n.slice(-1).toUpperCase()}` : `ctx.${field}`)];
      }
      if (n === 'pos' || n === 'vel') return this.vector(axes.map(a => `p.${n === 'vel' ? 'v' : ''}${a}`));
      if (n === 'bounds') return this.vector(['halfW', 'halfH', 'halfD'].map(a => `ctx.bounds.${a}`));
      return this.vector(axes.map((_, i) => `ctx.${n === 'center' ? 'centerComponent' : 'meanVelComponent'}(${i})`));
    }
    if (e.op === 'component') return [this.expr(e.args[0])[axes.indexOf(e.value!)]];
    if (e.op === 'unary') {
      const a = this.expr(e.args[0]);
      return e.type === 'vec3' ? this.vector(a.map(v => `-${v}`)) : [this.scalar(`${e.value}(${a[0]})`)];
    }
    if (e.op === 'ternary') {
      const cond = this.expr(e.args[0])[0], count = e.type === 'vec3' ? 3 : e.type === 'color' ? 4 : 1;
      const result = Array.from({ length: count }, () => this.name('_t'));
      this.line(`let ${result.join(', ')};`); this.line(`if (${cond}) {`);
      this.expr(e.args[1]).forEach((p, i) => this.line(`${result[i]} = ${p};`)); this.line('} else {');
      this.expr(e.args[2]).forEach((p, i) => this.line(`${result[i]} = ${p};`)); this.line('}'); return result;
    }
    if (e.op === 'binary') {
      const a = this.expr(e.args[0]); let op = e.value!;
      if (['&&', '||', 'and', 'or'].includes(op)) {
        const result = this.name('_b'); this.line(`let ${result} = ${a[0]};`);
        this.line(`if (${['&&', 'and'].includes(op) ? result : '!' + result}) {`);
        const b = this.expr(e.args[1]); this.line(`${result} = ${b[0]};`); this.line('}'); return [result];
      }
      const b = this.expr(e.args[1]);
      if (op === '==') op = '==='; if (op === '!=') op = '!==';
      const operation = (i: number) => {
        const x = a[e.args[0].type === 'vec3' ? i : 0], y = b[e.args[1].type === 'vec3' ? i : 0];
        return op === '/' ? this.divide(x, y) : op === '%' ? `(${y} === 0 ? 0 : ${x} % ${y})` : `(${x} ${op} ${y})`;
      };
      return e.type === 'vec3' ? this.vector(axes.map((_, i) => operation(i))) : [this.scalar(operation(0))];
    }
    if (e.op === 'mem') return [this.scalar(`p.getMem(Math.trunc(${this.expr(e.args[0])[0]}))`)];
    if (e.op === 'count') return [this.scalar(`${this.expr(e.args[0])[0]}.count`)];
    if (e.op === 'neighborMem') {
      const [nb, i] = this.expr(e.args[0]), slot = this.expr(e.args[1])[0];
      return [this.scalar(`${nb}.mem(${i}, Math.trunc(${slot}))`)];
    }
    if (e.op === 'neighborProp') {
      const [nb, i] = this.expr(e.args[0]), prop = e.value!;
      if (['id', 'group', 'dist'].includes(prop)) return [this.scalar(`${nb}.${prop}(${i})`)];
      const parts = axes.map(a => `${nb}.${prop === 'vel' ? 'v' : ''}${a}(${i})`);
      if (prop === 'vel' || prop === 'pos') return this.vector(parts);
      const offset = this.vector(parts.map((v, at) => `(${v} - p.${axes[at]})`));
      if (prop === 'offset') return offset;
      const length = this.scalar(`Math.hypot(${offset.join(', ')})`);
      return this.vector(offset.map(v => this.divide(v, length)));
    }
    if (e.op === 'aggregate') return this.aggregate(e);
    if (e.op !== 'call') throw new DslError(e.line, '类型错误', '表达式不可读取');
    const args = e.args.map(a => this.expr(a)), n = e.value!;
    const a = args[0] ?? [], b = args[1] ?? [], c = args[2] ?? [];
    if (n === 'vec') return this.vector([a[0], b[0], c[0] ?? '0']);
    if (['rgb', 'hsl', 'color01'].includes(n)) return this.color([a[0], b[0], c[0]], n === 'rgb' ? '1' : n === 'hsl' ? '2' : '0');
    if (n === 'rand') return [this.scalar('ctx.rand()')];
    if (n === 'nearest' || n === 'within') return [this.scalar(`ctx.${n}(${args.map(x => x[0]).join(', ')})`)];
    if (n === 'group_center') return this.vector(axes.map((_, i) => `ctx.groupCenterComponent(${a[0]}, ${i})`));
    if (n === 'dot') return [this.scalar(a.map((v, i) => `${v} * ${b[i]}`).join(' + '))];
    if (n === 'cross') return this.vector([`${a[1]} * ${b[2]} - ${a[2]} * ${b[1]}`,
      `${a[2]} * ${b[0]} - ${a[0]} * ${b[2]}`, `${a[0]} * ${b[1]} - ${a[1]} * ${b[0]}`]);
    if (n === 'len_sq') return [this.scalar(a.map(v => `${v} * ${v}`).join(' + '))];
    if (n === 'len' || n === 'dist') return [this.scalar(`Math.hypot(${a.map((v, i) => n === 'dist' ? `${v} - ${b[i]}` : v).join(', ')})`)];
    if (n === 'norm' || n === 'limit') {
      const length = this.scalar(`Math.hypot(${a.join(', ')})`);
      const factor = this.scalar(n === 'norm' ? this.divide('1', length) : `${length} > Math.max(0, ${b[0]}) ? ${this.divide(`Math.max(0, ${b[0]})`, length)} : 1`);
      return this.vector(a.map(v => `${v} * ${factor}`));
    }
    if (n === 'lerp') {
      const values = a.map((v, i) => `${v} + (${b[i]} - ${v}) * ${c[0]}`);
      return e.type === 'vec3' ? this.vector(values) : [this.scalar(values[0])];
    }
    if (n === 'sqrt') return [this.scalar(`${a[0]} <= 0 ? 0 : Math.sqrt(${a[0]})`)];
    if (n === 'clamp') return [this.scalar(`Math.max(${b[0]}, Math.min(${c[0]}, ${a[0]}))`)];
    if (n === 'smoothstep') {
      const delta = this.scalar(`${b[0]} - ${a[0]}`), x = this.scalar(`Math.max(0, Math.min(1, ${this.divide(`(${c[0]} - ${a[0]})`, delta)}))`);
      return [this.scalar(`${x} * ${x} * (3 - 2 * ${x})`)];
    }
    return [this.scalar(`Math.${n}(${args.map(p => p[0]).join(', ')})`)];
  }
  private aggregate(e: Expr): string[] {
    const nb = this.expr(e.args[0])[0], prop = e.value!;
    this.line(`__line = ${e.line};`);
    const comfort = e.args[1] ? this.expr(e.args[1])[0] : 'Infinity';
    const result = this.vector(['0', '0', '0']), i = this.name('_i');
    this.line(`for (let ${i} = 0; ${i} < ${nb}.count; ${i}++) {`); this.budget();
    if (prop === 'mean_pos' || prop === 'mean_vel') {
      axes.forEach((axis, at) => this.line(`${result[at]} += ${nb}.${prop === 'mean_vel' ? 'v' : ''}${axis}(${i})${prop === 'mean_pos' ? ` - p.${axis}` : ''};`));
    } else {
      const dist = this.scalar(`${nb}.buffer.distSq[${i}]`);
      this.line(`if (${comfort} >= 0 && ${dist} <= ${comfort} * ${comfort}) {`);
      const factor = this.scalar(`1 / Math.max(${dist}, 1e-3)`);
      axes.forEach((axis, at) => this.line(`${result[at]} -= (${nb}.${axis}(${i}) - p.${axis}) * ${factor};`)); this.line('}');
    }
    this.line('}');
    if (prop === 'mean_pos' || prop === 'mean_vel') {
      const count = this.scalar(`${nb}.count || 1`);
      result.forEach((r, at) => this.line(`${r} = ${r} / ${count}${prop === 'mean_pos' ? ` + p.${axes[at]}` : ''};`));
    }
    return result;
  }
  output(target: string, component: string | undefined, op: string, e: Expr): void {
    const parts = this.expr(e);
    if (target === 'color') {
      if (e.type === 'vec3') this.line(`p.setColor(${parts.join(', ')});`);
      else {
        this.line(`if (${parts[3]} === 1) p.setRgb(${parts.slice(0, 3).join(', ')});`);
        this.line(`else if (${parts[3]} === 2) p.setHsl(${parts.slice(0, 3).join(', ')});`);
        this.line(`else p.setColor(${parts.slice(0, 3).join(', ')});`);
      }
    } else if (target === 'scale') this.line(`p.setScale(${parts[0]});`);
    else {
      const values = component ? axes.map(a => a === component ? parts[0] : '0') : parts;
      this.line(`p.${target === 'accel' ? 'addAccel' : target === 'force' ? 'addForce' : 'addVel'}(${values.map(v => op === '-=' ? `-(${v})` : v).join(', ')});`);
    }
  }
  memory(slot: Expr, op: string, rhs: Expr): void {
    const index = this.scalar(`Math.trunc(${this.expr(slot)[0]})`), value = this.expr(rhs)[0];
    this.line(`p.setMem(${index}, ${op === '=' ? value : `p.getMem(${index}) ${op[0]} ${value}`});`);
  }
  action(name: string, args: Expr[]): void {
    const parts = args.map(a => this.expr(a));
    const vector = args[0].type === 'vec3';
    // The scalar entry points share the native steering implementation without borrowed vector objects.
    this.line(`p.${actions[name][0]}${vector ? 'XYZ' : ''}(${parts.flat().join(', ')});`);
  }
}

const ruleMath = Object.freeze(Object.create(null, Object.getOwnPropertyDescriptors(Math))) as Math;

export class DslRuleCompiler implements RuleCompilerPlugin {
  readonly language = 'dsl' as const;
  compile(source: string): RuleCompileResult {
    const valid = validateRuleSource(source, 'dsl');
    if (!valid.ok) return { ok: false, params: [], errorLine: valid.line,
      error: valid.reason === 'non-ascii-code'
        ? '[ASCII ONLY] 第 ' + valid.line + ' 行包含非英文字符 / DSL 规则代码与参数名请保持纯英文'
        : '[DSL 语法错误] 第 ' + valid.line + ' 行: 注释包含禁用标点或控制字符' };
    try {
      const parser = new Parser(tokenize(source), extractLineComments(source, 'dsl'));
      const body = parser.parse();
      const transpiledJs = body + '\n';
      const fn = new Function('p', 'ctx', 'param', 'Math', 'window', 'self', 'globalThis', 'document',
        'fetch', 'XMLHttpRequest', 'WebSocket', 'Worker', 'postMessage', 'Function',
        '"use strict";\n' + transpiledJs + '\n') as (...args: unknown[]) => void;
      const execute: ExecutableRuleFn = (p, ctx, param) => fn(p, ctx, param, ruleMath);
      const store = new ParticleStore(2), grid = new SpatialHashGrid(2), pool = new VecPool();
      const cursor = new ParticleCursor(store, pool), ctx = new RuleContext(store, grid, pool);
      for (const dim of [2, 3] as const) {
        const config: WorldConfig = { dim, count: 2, seed: 42, bounds: Object.freeze({ halfW: 320, halfH: 220, halfD: 220 }),
          boundary: 'wrap', dt: 1 / 60, damping: 0.04, maxSpeed: 180, initialSpeed: 0, cellSize: 45,
          colorMode: 'group', groups: DEFAULT_GROUPS, spawnLayout: 'random', ticksPerSecond: 60 };
        for (const count of [1, 2]) {
          store.resetSeeded(count, 42, dim, config.bounds, 0);
          store.posX.set([0, 1]); store.posY.fill(0); store.posZ.fill(0); store.selected[0] = count === 2 ? 1 : 0;
          grid.build(store, 45, dim, 'wrap', config.bounds);
          ctx.prepareGlobals(dim); cursor.bind(0, dim); ctx.bind(0, config, 0, 0); pool.reset();
          execute(cursor, ctx, (_key, def) => def);
        }
      }
      const transpiledWgsl = parser.wgsl.finish(parser.params.values());
      return { ok: true, params: [...parser.params.values()].map(p => p.spec), execute, transpiledJs, transpiledWgsl };
    } catch (error) {
      const message = conciseDiagnostic(error);
      const errorLine = error instanceof DslError ? error.line :
        (error as { dslLine?: number })?.dslLine ?? 1;
      return { ok: false, params: [], error: error instanceof DslError ? message :
        message.startsWith('[BUDGET]') ? `[BUDGET] 第 ${errorLine} 行: 循环次数超出单步上限` :
          `[DSL 运行错误] 第 ${errorLine} 行: ${message}`, errorLine };
    }
  }
}
