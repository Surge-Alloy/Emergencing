import type { Binding, Expr } from './dslCompiler';
import { ruleRuntime } from './wgslRuntime';

const environment: Record<string, string> = {
  x: 'pos.x', y: 'pos.y', z: 'pos.z', vx: 'vel.x', vy: 'vel.y', vz: 'vel.z',
  speed: 'length(vel)', mass: 'posMass[id].w', id: 'f32(id)', group: 'f32(groupId)',
  pos: 'pos', vel: 'vel', selected: 'selected', dt: 'u.dt', time: 'u.time',
  tick: 'f32(u.tick)', count: 'f32(u.count)', dim: 'f32(u.dim)', pitch: 'u.gridPitch',
  half_w: 'u.halfW', half_h: 'u.halfH', half_d: 'u.halfD', bounds: 'vec3f(u.halfW, u.halfH, u.halfD)',
  center: 'u.center.xyz', mean_vel: 'u.meanVel.xyz', ALL: '255.0',
};
const valueTypes = { num: 'f32', vec3: 'vec3f', color: 'vec4f', bool: 'bool' };
const axes = ['x', 'y', 'z'];

// Only compiler-generated binding names cross the shader boundary
export class WgslGenerator {
  private serial = 0;
  private lines: string[] = [];
  private needsNearest = false;
  private name() { return 'tmp' + this.serial++; }
  line(s: string) { this.lines.push(s); }
  private temp(value: string): string {
    const name = this.name();
    this.line(`let ${name} = ${value};`);
    return name;
  }
  finish(params: Iterable<{ binding: Binding }>): string {
    const declarations = Array.from(params, ({ binding }, i) =>
      `let ${binding.parts[0]} = u.params[${i >> 2}u][${i & 3}u];`);
    let indent = 1;
    const body = [...declarations, ...this.lines].map(line => {
      if (line.startsWith('}')) indent--;
      const formatted = '  '.repeat(indent) + line;
      if (line.endsWith('{')) indent++;
      return formatted;
    });
    const runtime = this.needsNearest ? ruleRuntime : ruleRuntime.replace(
      /\/\/ NEAREST_BLOCK_START[\s\S]*?\/\/ NEAREST_BLOCK_END\n?/, '');
    return runtime + body.join('\n') + '\n}\n';
  }
  declare(binding: Binding, value: Expr) {
    this.line(`var ${binding.parts[0]} = ${this.expr(value)};`);
  }
  condition(e: Expr) { this.line(`if (${this.expr(e)}) {`); }
  range(label: string, start: Expr, end: Expr) {
    const a = this.temp(`trunc(${this.expr(start)})`), b = this.temp(`trunc(${this.expr(end)})`);
    this.line(`for (var ${label} = ${a}; ${label} < ${b}; ${label} += 1.0) {`);
    this.line('if (!budget()) { break; }');
  }
  neighbors(label: string, nb: string, set: Expr) {
    this.line(`var ${nb} = ${this.expr(set)};`);
    this.line(`for (var ${label} = 0u; ${label} < ${nb}.count; ${label}++) {`);
    this.line('if (!budget()) { break; }');
  }
  assign(lhs: Expr, op: string, rhs: Expr) {
    const value = this.expr(rhs), target = this.expr(lhs);
    if (op === '/=') this.line(`${target} = ${lhs.type === 'vec3' ? 'dsl_vdiv' : 'dsl_div'}(${target}, ${value});`);
    else this.line(`${target} ${op} ${value};`);
  }
  memory(slot: Expr, op: string, rhs: Expr) {
    const index = this.temp(this.expr(slot)), value = this.expr(rhs);
    const result = op === '=' ? value : `dsl_get_mem(id, ${index}) ${op[0]} ${value}`;
    this.line(`dsl_set_mem(${index}, ${result});`);
  }
  output(base: string, component: string | undefined, op: string, rhs: Expr) {
    const v = this.expr(rhs);
    if (base === 'color') this.line(`${rhs.type === 'vec3' ? 'dsl_set_color' : 'apply_color'}(${v});`);
    else if (base === 'scale') this.line(`dsl_set_scale(${v});`);
    else {
      const fn = base === 'accel' ? 'dsl_add_accel' : base === 'force' ? 'dsl_add_force' : 'dsl_add_vel';
      const vector = component ? `vec3f(${axes.map(a => a === component ? v : '0.0').join(', ')})` : v;
      this.line(`${fn}(${op === '-=' ? '-' : ''}${vector});`);
    }
  }
  action(name: string, args: Expr[]) {
    const values = args.map(a => this.expr(a));
    if (name === 'steer' || name === 'align' || name === 'repel') {
      const fn = name === 'steer' ? 'steer_toward' : name === 'align' ? 'steer_vel' : 'repel_from';
      const gain = values[1] ?? (name === 'repel' ? '50.0' : '1.0');
      const cap = values[2] ?? (name === 'repel' ? '2.0' : '80.0');
      this.line(`dsl_${fn}(${values[0]}, ${gain}, ${cap});`);
    } else this.line(`dsl_${name}(${values.length === 3 ? `vec3f(${values.join(', ')})` : values[0]});`);
  }
  private expr(e: Expr): string {
    const n = e.value!;
    if (e.op === 'literal') {
      if (e.type === 'bool') return n;
      // Materialize literals at runtime to avoid WGSL const-evaluation errors
      return this.temp(`${Math.min(Number(n), 3.4028234e38)}f`);
    }
    if (e.op === 'local' || e.op === 'param') return e.binding!.parts[0];
    if (e.op === 'env') return environment[n] ?? `${1 << Number(n.slice(1))}.0`;
    if (e.op === 'component') return `${this.expr(e.args[0])}.${n}`;
    if (e.op === 'neighborMem' || e.op === 'neighborProp') {
      const [nb, i] = e.args[0].binding!.parts, p = `${nb}.ids[${i}]`;
      const kind = e.args[0].binding!.neighborKind;
      const pid = kind === 'within' ? `dsl_within_id(&${nb}, ${i})` : p;
      if (e.op === 'neighborMem') return `dsl_get_mem(${pid}, ${this.expr(e.args[1])})`;
      const delta = kind === 'within' ? `dsl_min_image(posMass[${pid}].xyz - pos)` : `neighbor_delta(&${nb}, ${i})`;
      const props: Record<string, string> = {
        id: `f32(${pid})`, group: `f32(particleMeta[${pid}] & 255u)`, dist: kind === 'within' ? `length(${delta})` : `sqrt(${nb}.distSq[${i}])`,
        dir: `dsl_norm(${delta})`, offset: delta, pos: `(pos + ${delta})`, vel: `planar(velPad[${pid}].xyz)`,
      };
      return props[n];
    }
    if (e.op === 'ternary') {
      const result = this.name();
      this.line(`var ${result}: ${valueTypes[e.type as keyof typeof valueTypes]};`);
      this.condition(e.args[0]);
      this.line(`${result} = ${this.expr(e.args[1])};`);
      this.line('} else {');
      this.line(`${result} = ${this.expr(e.args[2])};`);
      this.line('}');
      return result;
    }
    if (e.op === 'binary' && ['&&', 'and', '||', 'or'].includes(n)) {
      const result = this.name();
      this.line(`var ${result} = ${this.expr(e.args[0])};`);
      this.line(`if (${n === 'and' || n === '&&' ? '' : '!'}${result}) {`);
      this.line(`${result} = ${this.expr(e.args[1])};`);
      this.line('}');
      return result;
    }
    const args = e.args.map(arg => this.expr(arg));
    const [a, b, c] = args, joined = args.join(', ');
    if (e.op === 'unary') return n === '+' ? a : `(${n}${a})`;
    if (e.op === 'binary') {
      if (n === '/') return `${e.type === 'vec3' ? 'dsl_vdiv' : 'dsl_div'}(${joined})`;
      if (n === '%') return `dsl_mod(${joined})`;
      if (n === '|' || n === '&') return `f32(i32(${a}) ${n} i32(${b}))`;
      return `(${a} ${n} ${b})`;
    }
    if (e.op === 'mem') return `dsl_get_mem(id, ${a})`;
    if (e.op === 'count') return `f32(${a}.count)`;
    if (e.op === 'aggregate') {
      const mode = n === 'mean_pos' ? 0 : n === 'mean_vel' ? 1 : 2;
      const kind = e.args[0].binding?.neighborKind;
      return this.temp(`${kind === 'within' ? 'aggregate_neighbors' : 'aggregate_nearest'}(&${a}, ${mode}u, ${b ?? '1e19f'})`);
    }
    switch (n) {
      case 'rand': return this.temp('dsl_rand(&rng_state)');
      case 'within': case 'nearest': {
        const nb = this.name();
        if (n === 'nearest') this.needsNearest = true;
        this.line(`var ${nb}: ${n === 'nearest' ? 'NearestSet' : 'WithinQuery'};`);
        this.line(`${n}(&${nb}, ${a}, ${b ?? (n === 'within' ? '48.0' : '120.0')}, ${c ?? '255.0'});`);
        return nb;
      }
      case 'vec': return `vec3f(${a}, ${b}, ${c ?? '0.0'})`;
      case 'color01': case 'rgb': case 'hsl':
        return `vec4f(${joined}, ${n === 'rgb' ? 1 : n === 'hsl' ? 2 : 0}.0)`;
      case 'group_center': case 'limit': case 'norm': case 'sqrt': case 'pow': case 'smoothstep':
        return `dsl_${n}(${joined})`;
      case 'len': return `length(${a})`;
      case 'len_sq': { const v = this.temp(a); return `dot(${v}, ${v})`; }
      case 'dist': return `distance(${joined})`;
      case 'lerp': return `mix(${joined})`;
      case 'round': return `floor(${a} + 0.5)`;
      case 'hypot': return `length(vec${args.length}f(${joined}))`;
      case 'clamp': return `max(${b}, min(${c}, ${a}))`;
      default: return `${n}(${joined})`;
    }
  }
}
