import { describe, expect, it, vi } from 'vitest';
import { DslRuleCompiler } from '../src/rules/dslCompiler';
import { JsRuleCompiler } from '../src/rules/jsCompiler';
import { createDefaultCompilerRegistry } from '../src/rules/registry';
import { DEFAULT_WORLD_CONFIG, SimulationWorld } from '../src/engine/world';
import { ParticleStore } from '../src/engine/particleStore';
import { SpatialHashGrid } from '../src/engine/spatialGrid';
import { VecPool } from '../src/engine/vecPool';
import { ParticleCursor, RuleContext, type RuleCompileResult } from '../src/rules/types';
import type { Dimension, RuleSpec } from '../src/engine/types';

const compiler = new DslRuleCompiler();
function compile(source: string): RuleCompileResult {
  const result = compiler.compile(source);
  expect(result.error, source).toBeUndefined(); expect(result.ok).toBe(true); return result;
}
function api(dim: Dimension = 3, count = 3) {
  const store = new ParticleStore(8), grid = new SpatialHashGrid(8), pool = new VecPool();
  const p = new ParticleCursor(store, pool), ctx = new RuleContext(store, grid, pool);
  const config = { ...DEFAULT_WORLD_CONFIG, dim, count, initialSpeed: 0, damping: 0 };
  store.resetSeeded(count, 42, dim, config.bounds, 0);
  store.posX.fill(0); store.posY.fill(0); store.posZ.fill(0);
  const bind = (id = 0) => {
    grid.build(store, config.cellSize, dim, config.boundary, config.bounds);
    ctx.prepareGlobals(dim); p.bind(id, dim); ctx.bind(id, config, 0, 0); pool.reset();
  };
  bind();
  return { store, grid, pool, p, ctx, config, bind };
}
function run(source: string, dim: Dimension = 3) {
  const env = api(dim); const result = compile(source);
  result.execute!(env.p, env.ctx, (_key, def) => def); return env;
}
function rule(code: string, id = 'dsl', language: 'dsl' | 'js' = 'dsl', kind?: 'color'): RuleSpec {
  return { id, name: '测试规则', language, kind, enabled: true, code, paramValues: {},
    scope: { mode: 'all', groupsMask: 255, rangeStart: 0, rangeEnd: 100 } };
}

// All DSL examples below deliberately remain 7-bit ASCII.
describe('DSL parameters, lexer and lexical scope', () => {
  it.each([
    ['param k = 1.5', 'k', 1.5, -100, 100, 0.1],
    ['param r = 90 [20 .. 200]', 'r', 90, 20, 200, 1],
    ['param g = -220 [-500 .. 50 : 5]', 'g', -220, -500, 50, 5],
    ['param gain = 1.2 [0 .. 5 step 0.05]', 'gain', 1.2, 0, 5, 0.05],
    ['param gain = 1.2 [0 .. 5]', 'gain', 1.2, 0, 5, 0.025],
    ["param('k', 1.5, 0, 10, 0.1)", 'k', 1.5, 0, 10, 0.1],
    ["param('g', -220, -500, 50, 5)", 'g', -220, -500, 50, 5],
    ["param('k', 1.5)", 'k', 1.5, -100, 100, 0.1],
    ['param g = -220', 'g', -220, -220, 100, 0.1],
  ] as const)('extracts %s and binds a read-only numeric key', (source, key, defaultValue, min, max, step) => {
    const result = compile(source + '\nmem[0] = ' + key);
    expect(result.params).toEqual([{ key, defaultValue, min, max, step }]);
    const env = api(); result.execute!(env.p, env.ctx, () => 3.25);
    expect(env.store.nextMem[0]).toBe(3.25);
    expect(compiler.compile(source + '\n' + key + ' = 3')).toMatchObject({ ok: false, errorLine: 2 });
  });
  it('supports expression params, reuse and static collection in untaken branches', () => {
    const result = compile("let a = param('k', 2)\nif false { mem[0] = param('hidden', 4) }\nmem[1] = param('k', 2) + k + a");
    expect(result.params.map(p => p.key)).toEqual(['k', 'hidden']);
    const env = api(); result.execute!(env.p, env.ctx, (_k, def) => def);
    expect(env.store.nextMem[1]).toBe(6);
  });
  it('accepts all comments, separators and multiline calls / brackets', () => {
    const source = `# start
param k = 2 [
 -3 .. 5 : .5
]
let a = vec(
 1, // one
 2, /* two */
 3
); let b = (a +
 vec(1, 1, 1))
/* a block
comment */
accel += b * k;`;
    expect(Array.from(run(source).store.accX).slice(0, 1)).toEqual([4]);
    expect(run(source).store.accY[0]).toBe(6);
    expect(run(source).store.accZ[0]).toBe(8);
    compile('param r=90[20..200]\nfor i in 0..2 { mem[0] += i }');
    compile('let a=1\rlet b=2\r\naccel.x += a+b\n');
  });
  it('scopes locals, snapshots vectors and supports component writes', () => {
    const { store } = run(`let v = vec(2, 4, 6)
let copy = v
v *= v.x
v /= v.x
v.x += 1
v.y -= 1
v.z = 9
if true { let v = vec(9,9,9); accel += v }
accel += v + copy`);
    expect([store.accX[0], store.accY[0], store.accZ[0]]).toEqual([13, 14, 24]);
  });
  it('uses snapshot memory for compound writes and truncates slots', () => {
    const env = api(); env.store.mem[0] = 4;
    compile('mem[.9] += 3; mem[1] = mem[0]; mem[2] -= 2; mem[3] *= 7').execute!(env.p, env.ctx, (_k, d) => d);
    expect(Array.from(env.store.nextMem.slice(0, 4))).toEqual([7, 4, -2, 0]);
  });
});

describe('DSL scalar and vector operators', () => {
  it.each([
    ['2 + 3 * 4 - 1', 13], ['.5 + 1e-4', 0.5001], ['-(-2) + +3', 5],
    ['7 / 2', 3.5], ['1 / 0', 0], ['1 / exp(10000)', 0], ['5 % 0', 0], ['5 % 3', 2],
    ['G0 | G2 & ALL', 5], ['sqrt(-3)', 0], ['sqrt(9)', 3], ['abs(-4)', 4],
    ['sin(0)+cos(0)+tan(0)+atan2(0,1)', 1], ['min(2,3)+max(2,3)', 5],
    ['clamp(5,0,2)+floor(1.9)+ceil(1.1)+round(1.2)', 6], ['pow(2,3)+exp(0)', 9],
    ['hypot(3,4)', 5], ['hypot(2,3,6)', 7], ['smoothstep(0,1,.5)', 0.5], ['smoothstep(1,1,1)', 0],
    ['len(vec(3,4))', 5], ['len_sq(vec(2,3,6))', 49], ['dist(vec(1,1,1),vec(3,4,7))', 7],
    ['dot(vec(1,2,3),vec(4,5,6))', 32], ['lerp(1,3,.25)', 1.5], ['vec(3,4,0).len', 5], ['vec(3,4).len_sq', 25],
    ['(not false and true || false) ? 7 : 9', 7], ['(!true or false) ? 7 : 9', 9],
    ['(2 <= 2 && 3 > 2 && 2 >= 1 && 1 < 2 && true == true && false != true) ? 1 : 0', 1],
  ] as const)('evaluates %s', (source, expected) => {
    const { store } = run('mem[0] = ' + source); expect(store.nextMem[0]).toBeCloseTo(expected, 5);
  });
  it.each([
    ['vec(1,2,3)+vec(4,5,6)', [5,7,9]], ['vec(4,5,6)-vec(1,2,3)', [3,3,3]],
    ['vec(1,2,3)*2', [2,4,6]], ['2*vec(1,2,3)', [2,4,6]], ['vec(1,2,3)*vec(2,3,4)', [2,6,12]],
    ['vec(2,4,6)/2', [1,2,3]], ['vec(2,4,6)/0', [0,0,0]], ['-vec(1,2,3)', [-1,-2,-3]],
    ['cross(vec(1,0,0),vec(0,1,0))', [0,0,1]], ['norm(vec(3,0,0))', [1,0,0]],
    ['vec(0,0,0).norm', [0,0,0]], ['limit(vec(6,8,0),5)', [3,4,0]], ['limit(vec(1,2,3),0)', [0,0,0]],
    ['lerp(vec(1,2,3),vec(3,6,9),.5)', [2,4,6]], ['true ? vec(1,2,3) : vec(4,5,6)', [1,2,3]],
  ] as const)('scalarizes %s', (source, expected) => {
    const { store } = run('accel += ' + source);
    expect([store.accX[0], store.accY[0], store.accZ[0]]).toEqual(expected);
  });
  it('implements compound assignments, safe division and short circuit random evaluation', () => {
    const env = run(`let v=vec(1,2,3)
v += vec(1,2,3)
v -= vec(1,1,1)
v *= 2
v /= 0
let n=2; n+=3; n-=1; n*=4; n/=0
accel += v; mem[0]=n
let a = false and rand() > 0
let b = true or rand() > 0
mem[1] = (a or b) ? 1 : rand()`);
    expect([env.store.accX[0], env.store.accY[0], env.store.accZ[0], env.store.nextMem[0]]).toEqual([0,0,0,0]);
    const random = vi.spyOn(env.ctx, 'rand');
    compile('let a=false && rand()>0; let b=true || rand()>0; mem[0]=true ? 1 : rand()').execute!(env.p, env.ctx, (_k,d)=>d);
    expect(random).not.toHaveBeenCalled();
  });
  it('does not allocate pooled vectors for vector operations or native vector actions', () => {
    const result = compile(`let nb=within(20)
let v = cross(pos, vel) + nb.mean_pos - center
accel += norm(v) + group_center(group) + mean_vel + bounds
steer(v); align(v); repel(v)`);
    const env = api(); const alloc = vi.spyOn(env.pool, 'alloc');
    result.execute!(env.p, env.ctx, (_k,d)=>d);
    expect(alloc).not.toHaveBeenCalled();
    expect(result.transpiledJs).toMatch(/let _v\d+x =/);
    expect(result.transpiledJs).not.toContain('ctx.vec(');
    expect(result.transpiledJs).not.toMatch(/=>|new (?!Error)|ctx\.vec\(/);
  });
});

describe('DSL neighborhood queries, reductions and loops', () => {
  it.each([2,3] as const)('reads all neighbor fields and reductions in %sD', dim => {
    const env = api(dim); env.store.posX.set([0,3,0]); env.store.posY.set([0,0,4]);
    env.store.velX.set([0,2,4]); env.store.velY.set([0,1,3]); env.store.group.set([0,1,2]);
    env.store.mem[4] = 5; env.store.mem[8] = 7; env.bind();
    const source = `let nb=nearest(2,10,G1|G2)
mem[0]=nb.count
mem[1]=nb.mean_pos.x + nb.mean_pos().y
mem[2]=nb.mean_vel().x + nb.mean_vel.y
let sum=0
for n in nb {
 sum += n.dist + n.dir.len + n.pos.x + n.pos.y + n.vel.x + n.vel.y + n.group + n.mem[.9]
 accel += n.offset - n.dir * n.dist
}
mem[3]=sum
accel += nb.separation(10) + nb.sep(10) + nb.separation`;
    compile(source).execute!(env.p, env.ctx, (_k,d)=>d);
    expect(Array.from(env.store.nextMem.slice(0,4))).toEqual([2, 3.5, 5, 41]);
    expect(env.store.accX[0]).toBeCloseTo(-1);
    expect(env.store.accY[0]).toBeCloseTo(-0.75);
    expect(env.store.accZ[0]).toBe(0);
  });
  it('filters by masks, radius, max count and snapshots simultaneous query handles', () => {
    const env = api(); env.store.posX.set([0,3,8]); env.store.group.set([0,1,2]); env.bind();
    compile(`let a=within(20,8,G1)
let b=nearest(1,20,G2)
mem[0]=a.count
mem[1]=a.mean_pos.x
mem[2]=b.mean_pos.x
mem[3]=within(2).count`).execute!(env.p,env.ctx,(_k,d)=>d);
    expect(Array.from(env.store.nextMem.slice(0,4))).toEqual([1,3,8,0]);
  });
  it.each([2,3] as const)('uses minimum-image means / offsets across a wrap seam in %sD', dim => {
    const env = api(dim); env.store.posX.set([315,-315,-310]); env.bind();
    compile(`let nb=within(30)
mem[0]=nb.mean_pos.x
let sum=0
for n in nb { sum += n.offset.x; accel += n.dir }
mem[1]=sum
steer(nb.mean_pos,2,80)`).execute!(env.p,env.ctx,(_k,d)=>d);
    expect(env.store.nextMem[0]).toBeCloseTo(327.5); expect(env.store.nextMem[1]).toBe(25);
    expect(env.store.accX[0]).toBeCloseTo(27);
  });
  it('captures the neighbor iterable before the loop body can reassign its local', () => {
    const env=api(); env.store.posX.set([0,3,8]); env.bind();
    compile(`let nb=nearest(2,20)
let total=0
for n in nb { nb=within(0,1,0); total+=n.dist }
mem[0]=total`).execute!(env.p,env.ctx,(_k,d)=>d);
    expect(env.store.nextMem[0]).toBe(11);
  });
  it('preserves nonzero Z components across a 3D wrap seam', () => {
    const env=api(3); env.store.posZ.set([215,-215,-210]); env.store.velZ.set([0,2,4]); env.bind();
    compile(`let nb=nearest(2,30)
mem[0]=nb.mean_pos.z; mem[1]=nb.mean_vel.z
let total=0
for n in nb { total+=n.pos.z+n.vel.z+n.dir.z+n.offset.z }
mem[2]=total; accel+=nb.separation(30)`).execute!(env.p,env.ctx,(_k,d)=>d);
    expect(Array.from(env.store.nextMem.slice(0,3))).toEqual([227.5,3,488]);
    expect(env.store.accZ[0]).toBeCloseTo(-1/10-1/15);
  });
  it('handles empty and coincident neighbors without NaN', () => {
    const env = run(`let nb=within(10)
accel += nb.mean_pos + nb.mean_vel() + nb.separation + nb.sep(0)
for n in nb { accel += n.dir + norm(n.offset) }
let empty=within(10,1,0)
accel += empty.mean_pos + empty.mean_vel + empty.separation
mem[0]=empty.count`);
    expect([env.store.accX[0],env.store.accY[0],env.store.accZ[0],env.store.nextMem[0]]).toEqual([0,0,0,0]);
  });
  it('truncates range bounds once, supports nested break / continue and optional condition parentheses', () => {
    const { store } = run(`let total=0
let end=5.9
for i in 1.9 .. end {
 end=1
 if i == 2 { continue }
 for j in 0 .. 4 {
  if (j == 2) { break } else if j == 1 { total += 10 } else { total += 1 }
 }
 total += i
}
mem[0]=total`);
    expect(store.nextMem[0]).toBe(41);
  });
});

describe('DSL particle environment, actions and paused color rules', () => {
  it.each([2,3] as const)('matches native scalar and vector API actions in %sD', dim => {
    const a=api(dim), b=api(dim);
    for (const env of [a,b]) { env.store.posX[0]=2; env.store.velX[0]=3; env.store.mass[0]=2; env.bind(); }
    const dsl=`accel=vec(1,2,3); accel-=vec(1,1,1); accel.x+=2; accel.y-=1
force+=vec(4,6,8); force-=vec(2,2,2); force.z+=4
vel_delta+=vec(1,2,3); vel_delta-=vec(1,1,1); vel_delta.y+=1
steer(vec(4,5,6),2,20); align(vec(6,7,8),1,10); repel(vec(4,5,6),5,1); damp(.5)`;
    const js=`p.addAccel(1,2,3);p.addAccel(-1,-1,-1);p.addAccel(2,0,0);p.addAccel(0,-1,0);
p.addForce(4,6,8);p.addForce(-2,-2,-2);p.addForce(0,0,4);
p.addVel(1,2,3);p.addVel(-1,-1,-1);p.addVel(0,1,0);
p.steerToward(ctx.vec(4,5,6),2,20);p.steerVelocity(ctx.vec(6,7,8),1,10);p.repelFrom(ctx.vec(4,5,6),5,1);p.damp(.5);`;
    compile(dsl).execute!(a.p,a.ctx,(_k,d)=>d);
    const native=new JsRuleCompiler().compile(js); expect(native.ok).toBe(true); native.execute!(b.p,b.ctx,(_k,d)=>d);
    for(const name of ['accX','accY','accZ','dvX','dvY','dvZ'] as const) expect(a.store[name][0]).toBeCloseTo(b.store[name][0],6);
    compile('steer(pos); align(vel); repel(center)');
  });
  it('exposes all read-only world and particle bindings with group masks', () => {
    const env=api(); env.store.posX.set([2,4,6]); env.store.group.fill(0); env.store.selected[0]=1;
    env.store.velX.set([3,6,9]); env.bind();
    compile(`mem[0]=x+y+z+vx+vy+vz+speed+mass+id+group
mem[1]=selected and is_selected ? 1 : 0
mem[2]=center.x+mean_vel.x+group_center(group).x
mem[3]=bounds.x-half_w+bounds.y-half_h+bounds.z-half_d+dt+time+tick+dim+count+pitch
let mask=G0|G1|G2|G3|G4|G5|G6|G7
if mask != ALL { accel += vec(999,999,999) }`).execute!(env.p,env.ctx,(_k,d)=>d);
    expect(env.store.nextMem[0]).toBe(9); expect(env.store.nextMem[1]).toBe(1); expect(env.store.nextMem[2]).toBe(14);
    expect(env.store.nextMem[3]).toBeCloseTo(51+1/60,4); expect(env.store.accX[0]).toBe(0);
  });
  it.each([
    ['rgb(255,128,0)',[1,128/255,0]], ['hsl(120,1,.5)',[0,1,0]], ['vec(.2,.4,.6)',[.2,.4,.6]],
    ['color01(.2,.4,.6)',[.2,.4,.6]], ['true ? rgb(255,0,0) : hsl(120,1,.5)',[1,0,0]],
  ] as const)('applies paused %s and scale without physical side effects', (color,expected) => {
    const w=new SimulationWorld({count:1,initialSpeed:0}); const before=Array.from(w.store.posX);
    w.setRules([rule(`let c=${color}; color=c; scale=1.75; mem[0]=99; accel+=vec(999,999,999)`, 'color','dsl','color')]);
    w.buildSnapshot(); w.buildSnapshot();
    expect(w.getRuleDiagnostics()).toEqual({}); expect(w.tick).toBe(0);
    expect([w.store.customR[0],w.store.customG[0],w.store.customB[0]]).toEqual(expected.map(v=>Math.fround(v)));
    expect(w.store.scale[0]).toBe(1.75); expect(w.store.mem[0]).toBe(0); expect(Array.from(w.store.posX)).toEqual(before);
    expect(w.store.accX[0]).toBe(0);
  });
  it('supports explicit color actions and mutable color values', () => {
    const { store }=run(`set_rgb(255,0,0); set_color(.2,.3,.4); set_hsl(240,1,.5); set_scale(2)
let c=rgb(1,2,3); c=hsl(60,1,.5); color=c`);
    expect([store.customR[0],store.customG[0],store.customB[0],store.scale[0]]).toEqual([1,1,0,2]);
  });
});

const densityRule=`param radius=50 [10 .. 100]
let nb=within(radius,100)
let rho=1
for n in nb { let q=1-n.dist/radius; rho+=q*q*q }
mem[0]=rho`;
const pressureRule=`let nb=within(50,100)
let pressure=max(0,mem[0]-1)
for n in nb {
 let other=max(0,n.mem[0]-1)
 force-=n.dir * ((pressure+other)*.5/max(1,n.dist))
}
damp(.01)`;
const lifeRule=`let nb=within(15,100)
let alive=0
for n in nb { if n.mem[0] > .5 { alive+=1 } }
let current=mem[0] > .5
mem[0]=((current and (alive == 2 or alive == 3)) or (not current and alive == 3)) ? 1 : 0`;
function makeWorld(dim: Dimension, reverse: boolean) {
  const w=new SimulationWorld({dim,count:9,initialSpeed:0,damping:0,boundary:'wrap'});
  w.store.group.fill(0); w.store.posX.fill(0); w.store.posY.fill(0); w.store.posZ.fill(0);
  for(let i=0;i<9;i++) {
    const j=reverse?8-i:i; w.store.posX[j]=(i%3-1)*10; w.store.posY[j]=(Math.floor(i/3)-1)*10;
    w.store.posZ[j]=dim===3 ? (i%2)*3:0; w.store.mem[j*4]=[3,4,5].includes(i)?1:0;
  }
  return w;
}
function reversedEqual(a: SimulationWorld, b: SimulationWorld) {
  expect(a.getRuleDiagnostics()).toEqual({}); expect(b.getRuleDiagnostics()).toEqual({});
  for(let i=0;i<9;i++) {
    for(const key of ['posX','posY','posZ','velX','velY','velZ'] as const) expect(a.store[key][i]).toBeCloseTo(b.store[key][8-i],5);
    for(let k=0;k<4;k++) expect(a.store.mem[i*4+k]).toBeCloseTo(b.store.mem[(8-i)*4+k],5);
  }
}

describe('DSL synchronous multi-pass simulations and mixed stacks', () => {
  it.each([2,3] as const)('runs multi-pass SPH without traversal-order bias in %sD', dim => {
    const a=makeWorld(dim,false),b=makeWorld(dim,true), rules=[rule(densityRule,'density'),rule(pressureRule,'pressure')];
    a.setRules(rules);b.setRules(rules);a.step(10);b.step(10);reversedEqual(a,b);
    expect(a.store.mem[0]).toBeGreaterThan(1); expect(a.store.velX[0]).toBeLessThan(0);
    expect(Array.from(a.buildSnapshot().positions).every(Number.isFinite)).toBe(true);
  });
  it.each([2,3] as const)('runs synchronous Life over several generations in %sD', dim => {
    const a=makeWorld(dim,false),b=makeWorld(dim,true);
    const cells=Array.from({length:9},(_,i)=>a.store.mem[i*4]);
    const expected=cells.map((current,i)=>{
      let alive=0; for(let j=0;j<9;j++) if(i!==j && Math.hypot(a.store.posX[i]-a.store.posX[j],a.store.posY[i]-a.store.posY[j],a.store.posZ[i]-a.store.posZ[j])<=15) alive+=cells[j];
      return alive===3 || (current===1&&alive===2) ? 1:0;
    });
    a.setRules([rule(lifeRule)]); b.setRules([rule(lifeRule)]); a.step();b.step();reversedEqual(a,b);
    expect(Array.from({length:9},(_,i)=>a.store.mem[i*4])).toEqual(expected);
    a.step(5);b.step(5);reversedEqual(a,b);
    expect(Array.from({length:9},(_,i)=>a.store.mem[i*4]).every(v=>v===0||v===1)).toBe(true);
  });
  it.each([2,3] as const)('combines one DSL pass and one JS pass with synchronous memory in %sD', dim => {
    const a=makeWorld(dim,false),b=makeWorld(dim,true);
    const rules=[rule(densityRule,'density'),rule('const nb=ctx.within(50,100); for(let i=0;i<nb.count;i++) p.addAccelVec(nb.dirTo(i),-nb.mem(i,0)); p.setMem(1,p.getMem(0));','js','js')];
    a.setRules(rules);b.setRules(rules);a.step(5);b.step(5);reversedEqual(a,b);
    expect(a.store.mem[1]).toBe(a.store.mem[0]);expect(a.store.mem[0]).toBeGreaterThan(1);
    if(dim===2) expect(Array.from(a.store.posZ.slice(0,9))).toEqual(new Array(9).fill(0));
  });
  it('keeps dynamic params active without recompiling', () => {
    const w=makeWorld(2,false);w.setRules([rule('param g=-60 [-120 .. 0 : 1]\naccel.y+=g')]);
    w.step();expect(w.store.velY[0]).toBe(-1);w.updateRuleParams('dsl',{g:-120});w.step();expect(w.store.velY[0]).toBe(-3);
  });
});

describe('DSL diagnostics and dry-run budgets', () => {
  it.each([
    ['# ok\nlet \u4e2d = 1',2,'[ASCII ONLY]'], ['# ok\rlet \u4e2d = 1',2,'[ASCII ONLY]'],
    ['let a=1\nlet = 2',2,'[DSL 语法错误]'], ['# ok\nlet a=pos+5',2,'[DSL 类型错误]'],
    ['# ok\naccel+=3',2,'[DSL 类型错误]'], ['# ok\npos=vec(1,2)',2,'[DSL 类型错误]'],
    ['# ok\nlet a=missing',2,'[DSL 名称错误]'], ['# ok\nfor i in 0 .. 100000 {}',2,'[BUDGET]'],
    ['let v=vec(1,2)\nv+=3',2,'[DSL 类型错误]'], ['let v=vec(1,2)\nv*=v',2,'[DSL 类型错误]'],
    ['# ok\nif 1 {}',2,'[DSL 类型错误]'], ['# ok\nlet b=true+1',2,'[DSL 类型错误]'],
    ['# ok\nlet a=1==true',2,'[DSL 类型错误]'], ['# ok\nlet a=true?1:vec(1,2)',2,'[DSL 类型错误]'],
    ['# ok\nbreak',2,'[DSL 语法错误]'], ['# ok\ncontinue',2,'[DSL 语法错误]'],
    ['# ok\nlet pos=1',2,'[DSL 语法错误]'], ['let a=1\nlet a=2',2,'[DSL 语法错误]'],
    ['if true { let a=1 }\nmem[0]=a',2,'[DSL 名称错误]'], ['# ok\nlet a=accel',2,'[DSL 类型错误]'],
    ['# ok\nfor n in 4 {}',2,'[DSL 类型错误]'], ['# ok\nlet v=vec(1,2); v.len=3',2,'[DSL 类型错误]'],
    ['# ok\nparam a=1[5 .. 1]',2,'[DSL 参数错误]'], ['# ok\nparam a=1[0 .. 5 : 0]',2,'[DSL 参数错误]'],
    ["# ok\nparam('x', 1)",2,'[DSL 语法错误]'], ['# ok\n/* unclosed',2,'[DSL 语法错误]'],
  ] as const)('reports exact line %s', (source,line,prefix) => {
    const r=compiler.compile(source);expect(r).toMatchObject({ok:false,params:[],errorLine:line});expect(r.error).toContain(prefix);
    expect(r.error).toMatch(/[\u4e00-\u9fff]/);expect(r.error).not.toMatch(/[\u00b7\u2022\u2219\u30fb\u2027\u3002]|\.\s*$/);
  });
  it('uses the exact ASCII diagnostic before parsing', () => {
    expect(compiler.compile('let ?\nlet \u4e2d = 1')).toEqual({ok:false,params:[],errorLine:2,error:'[ASCII ONLY] 第 2 行包含非英文字符 / DSL 规则代码与参数名请保持纯英文'});
  });
  it('probes both dimensions, empty queries and selected 2-particle branches', () => {
    for(const source of [
      'if dim == 3 { for i in 0..100000 {} }',
      'if selected { for i in 0..100000 {} }',
      'if within(10).count == 0 { for i in 0..100000 {} }',
      'if within(10).count > 0 { for i in 0..100000 {} }',
    ]) expect(compiler.compile(source).error).toContain('[BUDGET]');
  });
  it('guards loops at runtime too when the probe cannot enter their branch', () => {
    const w=makeWorld(2,false);w.setRules([rule('if tick > 0 { for i in 0 .. 100000 {} }')]);
    expect(w.getRuleDiagnostics()).toEqual({});w.step(2);expect(w.getRuleDiagnostics().dsl).toContain('[BUDGET]');
  });
  it('accepts exactly the loop budget and counts nested loops together', () => {
    compile('for i in 0 .. 50000 {}');
    expect(compiler.compile('for i in 0 .. 501 { for j in 0 .. 100 {} }')).toMatchObject({ok:false,errorLine:1});
    expect(compiler.compile('for i in 0 .. 2 {\n for j in 0 .. 50000 {}\n}')).toMatchObject({ok:false,errorLine:2});
  });
  it('exposes a self-contained JavaScript body with equivalent execution', () => {
    const source='param k=2\nlet v=vec(1,2,3)\naccel+=v/k\ncolor=rgb(255,128,0)';
    const result=compile(source), env=api();
    const execute=new Function('p','ctx','param','Math',result.transpiledJs!);
    execute(env.p,env.ctx,(_k: string,d: number)=>d,Math);
    expect([env.store.accX[0],env.store.accY[0],env.store.accZ[0]]).toEqual([.5,1,1.5]);
    expect(env.store.customG[0]).toBeCloseTo(128/255);
  });
  it('registers DSL without altering JS compiler registration', () => {
    const registry=createDefaultCompilerRegistry();expect(registry.compile('dsl','accel.y+=-9.8').ok).toBe(true);
    expect(registry.compile('js','p.addAccel(0,-9.8,0);').ok).toBe(true);
  });
});
