import { stripRuleComments } from '../src/rules/sourceValidation';
import { describe, expect, it } from 'vitest';
import { DEFAULT_WORLD_CONFIG, SimulationWorld } from '../src/engine/world';
import { GROUP_PALETTE, type Dimension, type RuleSpec } from '../src/engine/types';
import { JsRuleCompiler } from '../src/rules/jsCompiler';
import { createDefaultCompilerRegistry } from '../src/rules/registry';
import { PRESETS } from '../src/presets/presets';
import { ParticleStore } from '../src/engine/particleStore';
import { SpatialHashGrid } from '../src/engine/spatialGrid';
import { VecPool } from '../src/engine/vecPool';
import { ParticleCursor, RuleContext } from '../src/rules/types';
import { computeEmergenceMetrics, encodeInstanceColors } from '../src/engine/metrics';
import { RuleCompilerRegistry } from '../src/rules/registry';

function rule(code: string, scope: Partial<RuleSpec['scope']> = {}): RuleSpec {
  return { id: 'test', name: 'Test', language: 'js', enabled: true, code, paramValues: {},
    scope: { mode: 'all', groupsMask: 15, rangeStart: 0, rangeEnd: 0, ...scope } };
}
function world(dim: Dimension = 2, count = 9) {
  const w = new SimulationWorld({ dim, count, initialSpeed: 0, damping: 0, boundary: 'bounce',
    bounds: { halfW: 300, halfH: 220, halfD: 220 } });
  w.store.posX.fill(0); w.store.posY.fill(0); w.store.posZ.fill(0);
  return w;
}

for (const dim of [2, 3] as const) {
  it(`steers toward eight-neighbor centroid in ${dim}D`, () => {
    const w = world(dim);
    for (let i = 1; i <= 8; i++) {
      w.store.posX[i] = 20 + (i & 1 ? 2 : -2);
      w.store.posY[i] = 10 + (i & 2 ? 2 : -2);
      w.store.posZ[i] = dim === 3 ? 6 + (i & 4 ? 2 : -2) : 0;
    }
    w.setRules([rule('const nb = ctx.nearest(8, 100); if (nb.count > 0) p.steerToward(nb.meanPos(), 2.0);')]);
    w.step();
    expect(w.getRuleDiagnostics()).toEqual({});
    expect(w.store.velX[0]).toBeCloseTo(40 / 60, 6);
    expect(w.store.velY[0]).toBeCloseTo(20 / 60, 6);
    expect(w.store.velZ[0]).toBeCloseTo(dim === 3 ? 12 / 60 : 0, 6);
  });
  it(`applies gravity and discovers parameters in ${dim}D`, () => {
    const w = world(dim, 1);
    w.setRules([rule("p.addAccel(0, param('g', -9.81, -30, 30), 90);")]);
    expect(w.getCompiledParamSpecs().test).toEqual([{ key: 'g', defaultValue: -9.81, min: -30, max: 30, step: 0.1 }]);
    w.step();
    expect(w.store.velY[0]).toBeCloseTo(-9.81 / 60, 6);
    expect(w.store.velZ[0]).toBeCloseTo(dim === 3 ? 1.5 : 0);
  });
}

it('averages minimum-image deltas across the wrap seam', () => {
  const w = world(2, 3); w.setConfig({ boundary: 'wrap' });
  w.store.posX.set([295, -295, -295]);
  w.setRules([rule('const nb = ctx.nearest(2, 30); p.setMem(0, nb.meanPos().x); p.steerToward(nb.meanPos());')]);
  w.step();
  expect(w.store.mem[0]).toBeCloseTo(305);
  expect(w.store.velX[0]).toBeGreaterThan(0);
});

it.each([
  [{ mode: 'groups', groupsMask: 2 }, [1, 5]],
  [{ mode: 'selected' }, [2, 4]],
  [{ mode: 'range', rangeStart: 2, rangeEnd: 4 }, [2, 3, 4]],
] as const)('respects subset scope %j', (scope, ids) => {
  const w = world(2, 6); w.store.group.set([0, 1, 2, 3, 0, 1]); w.setSelection([2, 4]);
  w.setRules([rule('p.addAccel(60, 0);', scope)]); w.step();
  for (let i = 0; i < 6; i++) expect(w.store.velX[i]).toBe((ids as readonly number[]).includes(i) ? 1 : 0);
});

it('is synchronous under particle-order reversal, including memory', () => {
  const a = world(3, 3), b = world(3, 3);
  a.store.posX.set([-13, 3, 21]); a.store.posY.set([4, -7, 11]); a.store.velX.set([1, 2, -3]);
  for (let i = 0; i < 3; i++) {
    b.store.posX[2-i] = a.store.posX[i]; b.store.posY[2-i] = a.store.posY[i]; b.store.velX[2-i] = a.store.velX[i];
  }
  const r = rule('const nb = ctx.nearest(2, 100); p.steerToward(nb.meanPos()); p.steerVelocity(nb.meanVel()); p.setMem(0, p.getMem(0) + 1);');
  a.setRules([r]); b.setRules([r]); a.step(5); b.step(5);
  for (let i = 0; i < 3; i++) {
    expect(a.store.posX[i]).toBeCloseTo(b.store.posX[2-i], 5);
    expect(a.store.posY[i]).toBeCloseTo(b.store.posY[2-i], 5);
    expect(a.store.mem[i*4]).toBe(5);
  }
});

describe('compiler diagnostics and preset smoke tests', () => {
  const compiler = new JsRuleCompiler();
  it('rejects non-ASCII with exact first line', () => {
    for (const source of ['// OK\nconst \u4e2d = 1;', "param('\u91cd\u529b', -9.8)"]) {
      const result = compiler.compile(source);
      expect(result.ok).toBe(false); expect(result.error).toContain('[ASCII ONLY]');
      expect(result.errorLine).toBe(source.includes('\n') ? 2 : 1);
    }
  });
  it('rejects infinite loops without hanging', () => {
    expect(compiler.compile('while(true){}').error).toBe('[BUDGET] 循环迭代次数超出上限');
    expect(compiler.compile('p.damp(0);\nconst \u4e2d = 1;').error).toBe('[ASCII ONLY] 第 2 行包含非英文字符 / 规则代码与参数名请保持纯英文');
  });
  it('registers the active DSL compiler', () => {
    const registry = createDefaultCompilerRegistry();
    expect(registry.compile('dsl', 'accel.y += -9.8')).toMatchObject({ ok: true, params: [] });
    expect(registry.compile('dsl', 'let =')).toMatchObject({ ok: false, errorLine: 1 });
  });
  for (const dim of [2, 3] as const) {
    it.each(PRESETS)(`runs $id for 20 finite steps in ${dim}D`, preset => {
      for (const r of preset.rules) {
        expect(stripRuleComments(r.code, r.language)).toMatch(/^[\x00-\x7F]+$/);
        expect(r.id).toMatch(/^[\x00-\x7F]+$/);
        expect(r.name).toMatch(/[\u4e00-\u9fff]/u);
        const result = createDefaultCompilerRegistry().compile(r.language, r.code);
        expect(result.ok, result.error).toBe(true);
        for (const param of result.params) {
          expect(param.comment).toMatch(/[\u4e00-\u9fff]/u);
          expect(param.comment).not.toMatch(/[\u00B7\u2022\u2219\u30FB\u2027\u3002]|\.\s*$/u);
        }
      }
      expect(preset.name + preset.summary).not.toMatch(/[\u00b7\u2022\u2219\u30fb\u2027\u3002]|\.$/);
      const w = new SimulationWorld({ ...preset.config, dim });
      w.setRules(preset.rules); w.step(20);
      const frame = w.buildSnapshot();
      expect(frame.tick).toBe(20); expect(frame.diagnostics).toEqual({});
      for (const values of [w.store.velX, w.store.velY, w.store.velZ]) {
        expect(values.subarray(0, frame.count).every(Number.isFinite)).toBe(true);
      }
      expect(w.store.mem.subarray(0, frame.count * 4).every(Number.isFinite)).toBe(true);
      expect(Array.from(frame.positions).every(Number.isFinite)).toBe(true);
      expect(Object.values(frame.metrics).every(Number.isFinite)).toBe(true);
      expect(Array.from(frame.colors).every(v => v >= 0 && v <= 1)).toBe(true);
      expect(frame.scales.every(v => Number.isFinite(v) && v >= 0.08 && v <= 3)).toBe(true);
      if (dim === 2) for (const values of [w.store.posZ, w.store.velZ, w.store.accZ]) {
        expect(values.subarray(0, frame.count).every(v => v === 0)).toBe(true);
      }
    });
  }
});

// Additional contract coverage: public cursor helpers, neighbor queries, metrics,
// tokenizer edge cases, configuration changes and failure recovery.

function api(dim: Dimension = 3, count = 3) {
  const store = new ParticleStore(8), pool = new VecPool(), grid = new SpatialHashGrid(8);
  const config = { ...DEFAULT_WORLD_CONFIG, dim, count, bounds: { halfW: 300, halfH: 220, halfD: 220 } };
  store.resetSeeded(count, 42, dim, config.bounds, 0);
  store.posX.fill(0); store.posY.fill(0); store.posZ.fill(0);
  store.velX.fill(0); store.velY.fill(0); store.velZ.fill(0);
  const p = new ParticleCursor(store, pool), ctx = new RuleContext(store, grid, pool);
  p.bind(0, dim); ctx.bind(0, config, 7, 7 / 60);
  const build = () => grid.build(store, config.cellSize, dim, config.boundary, config.bounds);
  build(); return { store, pool, grid, config, p, ctx, build };
}

describe('ParticleCursor', () => {
  it('exposes snapshot-only getters, pooled vectors and four memory slots', () => {
    const { p, store } = api();
    store.posX[0] = 7; store.posY[0] = 8; store.posZ[0] = 9;
    store.velX[0] = 3; store.velY[0] = 4; store.mass[0] = 2; store.selected[0] = 1; store.group[0] = 3;
    expect([p.id, p.group, p.selected, p.mass, p.speed]).toEqual([0, 3, true, 2, 5]);
    expect([p.x, p.y, p.z, p.vx, p.vy, p.vz]).toEqual([7, 8, 9, 3, 4, 0]);
    const pos = p.pos, vel = p.vel; pos.x = 999; vel.y = 999;
    expect([p.x, p.vy]).toEqual([7, 4]);
    store.mem[3] = 5; p.setMem(-1, 11); p.setMem(0, Infinity); p.setMem(1, 1e300);
    expect(p.getMem(7)).toBe(5); expect(store.nextMem[3]).toBe(11);
    expect(store.nextMem[0]).toBe(0); expect(store.nextMem[1]).toBe(0);
  });
  it('converts force by mass and accumulates vector acceleration and delta velocity', () => {
    const { p, store } = api(); store.mass[0] = 2;
    p.addForce(2, 4, 6); p.addForceVec({ x: 1, y: 2, z: 3 }, 2);
    p.addAccel(1, 1, 1); p.addAccelVec({ x: 1, y: 2, z: 3 }, 2); p.addVel(4, 5, 6);
    expect([store.accX[0], store.accY[0], store.accZ[0]]).toEqual([5, 9, 13]);
    expect([store.dvX[0], store.dvY[0], store.dvZ[0]]).toEqual([4, 5, 6]);
    expect([store.posX[0], store.velX[0]]).toEqual([0, 0]);
  });
  it('clamps steering, uses velocity error and softens inverse-square repulsion', () => {
    const { p, store } = api();
    p.steerToward({ x: 300, y: 400, z: 0 });
    expect(Math.hypot(store.accX[0], store.accY[0])).toBeCloseTo(80);
    store.clearAccumulators(); store.velX[0] = 2;
    p.steerVelocity({ x: 7, y: 0, z: 0 }, 2);
    expect(store.accX[0]).toBe(10);
    p.damp(0.5); expect(store.accX[0]).toBe(9);
    store.clearAccumulators(); p.repelFrom({ x: -2, y: 0, z: 0 }, 40, 4);
    expect(store.accX[0]).toBeCloseTo(2.5);
    p.repelFrom({ x: 0, y: 0, z: 0 }); expect(store.accX[0]).toBeCloseTo(2.5);
  });
  it('ignores non-finite inputs and Float32 overflow', () => {
    const { p, store } = api();
    p.addAccel(NaN, Infinity, -Infinity); p.addVel(Infinity, NaN, 1e300);
    p.addForceVec({ x: 1, y: 2, z: 3 }, NaN);
    p.steerToward({ x: NaN, y: 1, z: 2 });
    p.steerVelocity({ x: 1, y: 2, z: 3 }, Infinity);
    p.repelFrom({ x: 1, y: 1, z: 1 }, NaN); p.damp(NaN);
    expect([store.accX[0], store.accY[0], store.accZ[0], store.dvX[0], store.dvY[0], store.dvZ[0]]).toEqual([0, 0, 0, 0, 0, 0]);
    store.mass[0] = 0; p.addForce(10, 10, 10); expect(store.accX[0]).toBe(0);
  });
  it('forces Z reads and mutations to zero in 2D', () => {
    const { p, store } = api(2);
    store.posZ[0] = 5; store.velZ[0] = 9; store.accZ[0] = 2; store.dvZ[0] = 2;
    p.addAccel(1, 2, 3); p.addVel(1, 2, 3);
    p.steerToward({ x: 0, y: 0, z: 100 }); p.steerVelocity({ x: 0, y: 0, z: 100 });
    expect([p.z, p.vz, p.pos.z, p.vel.z, store.accZ[0], store.dvZ[0]]).toEqual([0, 0, 0, 0, 0, 0]);
  });
});

describe('NeighborView and RuleContext', () => {
  it('returns safe defaults for no neighbors and coincident points', () => {
    const { store, ctx, build } = api(3, 1);
    store.posX[0] = 7; store.posY[0] = 8; store.posZ[0] = 9; build();
    const nb = ctx.nearest(8);
    expect(nb.count).toBe(0); expect([nb.meanPos().x, nb.meanPos().y, nb.meanPos().z]).toEqual([7, 8, 9]);
    expect(nb.meanVel().len()).toBe(0); expect(nb.separationVec().len()).toBe(0);
    expect(() => nb.id(0)).toThrow('[NEIGHBOR]');
    store.count = 2; store.posX[1] = 7; store.posY[1] = 8; store.posZ[1] = 9; build();
    const coincident = ctx.nearest(1); expect(coincident.dirTo(0).len()).toBe(0);
    expect(coincident.separationVec().len()).toBe(0);
  });
  it('provides boundary-aware indexed positions, velocities, direction and separation', () => {
    const { store, ctx, build } = api();
    store.posX.set([295, -295, 285]); store.posY.set([0, 0, 0]); store.posZ.set([0, 0, 0]);
    store.velX.set([0, 3, 1]); store.velY.set([0, 2, 4]); store.velZ.set([0, 1, 3]);
    store.group.set([0, 1, 2]); build();
    const nb = ctx.nearest(2, 20);
    expect(nb.count).toBe(2); expect(nb.id(0)).toBe(1); expect(nb.group(0)).toBe(1);
    expect([nb.x(0), nb.y(0), nb.z(0), nb.dist(0)]).toEqual([305, 0, 0, 10]);
    expect([nb.vx(0), nb.vy(0), nb.vz(0)]).toEqual([3, 2, 1]);
    expect([nb.dirTo(0).x, nb.dirTo(0).y, nb.dirTo(0).z]).toEqual([1, 0, 0]);
    expect([nb.meanVel().x, nb.meanVel().y, nb.meanVel().z]).toEqual([2, 3, 2]);
    expect(nb.separationVec().len()).toBeCloseTo(0);
    expect(nb.separationVec(9).len()).toBe(0);
    for (const bad of [-1, 2, 0.5, NaN]) expect(() => nb.dist(bad)).toThrow();
  });
  it('supports independent saved query views, group masks and default caps', () => {
    const { store, ctx, build } = api(); store.posX.set([0, 5, 10]); store.group.set([0, 1, 2]); build();
    const a = ctx.nearest(8, undefined, ctx.G1);
    const b = ctx.within(20, undefined, ctx.G2);
    expect(a.count).toBe(1); expect(a.id(0)).toBe(1); expect(b.id(0)).toBe(2);
    expect(a.id(0)).toBe(1);
    expect([ctx.G0, ctx.G1, ctx.G2, ctx.G3, ctx.ALL]).toEqual([1, 2, 4, 8, 255]);
    expect([ctx.dt, ctx.time, ctx.tick, ctx.dim, ctx.count]).toEqual([1/60, 7/60, 7, 3, 3]);
    expect(ctx.bounds.halfW).toBe(300); expect(ctx.vec().len()).toBe(0);
    expect([ctx.vec(1, 2, 3).x, ctx.vec(1, 2, 3).y, ctx.vec(1, 2, 3).z]).toEqual([1, 2, 3]);
  });
  it('uses dimension-aware velocities and genuine 3D separation', () => {
    const { store, ctx, build, config } = api(); store.posZ.set([0, 2, 4]); store.velZ.set([0, 2, 4]); build();
    const nb = ctx.nearest(2); expect(nb.meanPos().z).toBe(3); expect(nb.meanVel().z).toBe(3);
    expect(nb.separationVec().z).toBeCloseTo(-0.75);
    config.dim = 2; build(); ctx.bind(0, config, 0, 0);
    const flat = ctx.nearest(2); expect(flat.meanPos().z).toBe(0); expect(flat.vz(0)).toBe(0);
  });
  it('seeds mulberry32 reproducibly per particle and tick', () => {
    const { ctx, config } = api();
    const sequence = [ctx.rand(), ctx.rand(), ctx.rand()];
    ctx.bind(0, config, 7, 7 / 60); expect([ctx.rand(), ctx.rand(), ctx.rand()]).toEqual(sequence);
    ctx.bind(1, config, 7, 7 / 60); expect(ctx.rand()).not.toBe(sequence[0]);
    ctx.bind(0, config, 8, 8 / 60); expect(ctx.rand()).not.toBe(sequence[0]);
    for (let i = 0; i < 100; i++) { const x = ctx.rand(); expect(x).toBeGreaterThanOrEqual(0); expect(x).toBeLessThan(1); }
  });
});

describe('compiler lexical protection and parameter discovery', () => {
  const compiler = new JsRuleCompiler();
  it.each([
    'for (;;) {}', 'for (;;) ;', 'while (true) p.addAccel(1, 0);', 'do {} while(true);', 'do;while(true);',
    'for (;;) for (;;) {}', 'outer: for(;;) { continue outer; }',
    'while(true) if (p.id === 0) continue; else break;',
    'const f = () => { while(true) {} }; f();',
    'const x = `${(() => { while(true) {} })()}`;',
  ])('guards loops: %s', code => {
    const result = compiler.compile(code); expect(result.ok).toBe(false); expect(result.error).toContain('[BUDGET]');
  });
  it.each([
    'for(let i=0;i<3;i++) p.addAccel(1, 0);',
    'for (const x of [1, 2]) { p.addAccel(x, 0); }',
    'for (const key in {a: 1}) p.addAccel(1, 0);',
    'let i=0; do i++; while(i<3);',
    'let i=0; while(i++<3) if(i%2) p.addAccel(1,0); else p.addAccel(0,1);',
    'for(let i=0;i<2;i++) for(let j=0;j<2;j++) p.addAccel(1,0);',
    'let i=0; do do i++; while(i<2); while(i<3);',
    'const s = "while(true){} for(;;){} do {"; // while(true){}\n/* for(;;){} */ p.addAccel(1, 0);',
    'const re = /while\\(true\\)\\{\\}/; const s = `while(true){} ${1+2}`;',
  ])('preserves valid JS and ignores non-code loop text: %s', code => {
    const result = compiler.compile(code); expect(result.error).toBeUndefined(); expect(result.ok).toBe(true);
  });
  it('discovers literal parameters in unreachable and neighbor branches without scanning comments or strings', () => {
    const result = compiler.compile(`
// param('fake', 1)
const s = "param('also_fake', 2)";
if (false) param('unreachable', 3, 0, 9, 0.5);
const nb = ctx.nearest(8);
if (nb.count > 0) p.addAccel(param('neighbor', 4, 0, 10), 0);
if (nb.count === 0) p.addAccel(param('alone', 5), 0);
const key = 'dynamic'; param(key, 6);
`);
    expect(result.ok).toBe(true);
    expect(result.params.map(p => p.key).sort()).toEqual(['alone', 'dynamic', 'neighbor', 'unreachable']);
    expect(result.params.find(p => p.key === 'unreachable')).toEqual({ key: 'unreachable', defaultValue: 3, min: 0, max: 9, step: 0.5 });
  });
  it.each([
    "param('bad-key', 1)", "if(false) param('bad key', 1)", "param('x', NaN)",
    "param('x', 1, 10, -10)", "param('x', 1, 0, 2, 0)", "const k='bad key';param(k,1)",
  ])('rejects invalid param calls: %s', code => expect(compiler.compile(code).error).toContain('[PARAM]'));
  it.each(['missingReference()', 'p.notAMethod()', 'ctx.nearest(2).notAMethod()'])('probes reference and type errors: %s', code => {
    expect(compiler.compile(code).ok).toBe(false);
  });
  it('probes both zero and nonzero neighbors', () => {
    expect(compiler.compile('if(ctx.nearest(1).count > 0) missingReference();').ok).toBe(false);
    expect(compiler.compile('if(ctx.nearest(1).count === 0) missingReference();').ok).toBe(false);
  });
  it('shadows browser globals and blocks direct eval and budget tampering', () => {
    const globals = ['window', 'self', 'globalThis', 'document', 'fetch', 'XMLHttpRequest', 'WebSocket', 'Worker', 'postMessage', 'Function'];
    for (const name of globals) expect(compiler.compile(`if(typeof ${name} !== 'undefined') throw new Error('not shadowed');`).ok).toBe(true);
    expect(compiler.compile('eval("1")').error).toContain('[SANDBOX]');
    expect(compiler.compile('let __ops=0;').error).toContain('[SANDBOX]');
    expect(compiler.compile('Math.random = () => 1;').ok).toBe(false);
  });
  it('reports syntax and parameter key lines and sanitizes diagnostic copy', () => {
    expect(compiler.compile('let x = ;').ok).toBe(false);
    expect(compiler.compile("\nparam('bad-key', 1)").errorLine).toBe(2);
    const result = compiler.compile('throw new Error("bad\\u00b7text\\u2022end\\u3002.")');
    expect(result.error).not.toMatch(/[\u00b7\u2022\u2219\u30fb\u2027\u3002]|\.$/);
    expect(compiler.compile('// ok\rconst \u4e2d = 1;').errorLine).toBe(2);
    expect(compiler.compile('// ok\r\nconst \u4e2d = 1;').errorLine).toBe(2);
  });
  it('supports language-agnostic compiler plugins', () => {
    const registry = new RuleCompilerRegistry();
    expect(registry.compile('js', '').ok).toBe(false);
    registry.register({ language: 'js', compile: () => ({ ok: true, params: [], execute: p => p.addAccel(60, 0) }) });
    const w = new SimulationWorld({ count: 1, initialSpeed: 0, damping: 0 }, registry);
    w.setRules([rule('not JavaScript')]); w.step(); expect(w.store.velX[0]).toBe(1);
  });
});

describe('world state, integration and diagnostics', () => {
  it('uses the exact default configuration without shared mutable bounds', () => {
    const w = new SimulationWorld(); expect(w.getConfig()).toEqual(DEFAULT_WORLD_CONFIG);
    const config = w.getConfig(); config.bounds.halfW = 1;
    expect(w.getConfig().bounds.halfW).toBe(320);
    expect(w.store.count).toBe(1800);
  });
  it('preserves parameter edits across recompiles, discovers defaults and ignores non-finite edits', () => {
    const w = world(2, 1), r = rule("p.addAccel(param('force', 60, 0, 300), 0);");
    r.paramValues.force = 120; w.setRules([r]); w.step(); expect(w.store.velX[0]).toBe(2);
    w.updateRuleParams('test', { force: 180 }); w.step(); expect(w.store.velX[0]).toBe(5);
    w.setRules([{ ...r, paramValues: {} }]); w.step(); expect(w.store.velX[0]).toBe(8);
    w.updateRuleParams('test', { force: NaN }); w.step(); expect(w.store.velX[0]).toBe(11);
    const specs = w.getCompiledParamSpecs(); specs.test[0].defaultValue = 999;
    expect(w.getCompiledParamSpecs().test[0].defaultValue).toBe(60);
    expect(r.paramValues.force).toBe(120);
  });
  it('double-buffers each rule and commits memory between rules and preserves unwritten slots', () => {
    const w = world(2, 1); w.store.mem.set([2, 3, 4, 5]);
    w.setRules([rule('p.setMem(0,p.getMem(0)+1);'), { ...rule('p.setMem(1,p.getMem(0));'), id: 'second' }]);
    w.step(); expect(Array.from(w.store.mem.subarray(0, 4))).toEqual([3, 3, 4, 5]);
  });
  it('disables faulting rules without crashing or stopping healthy rules', () => {
    const w = world(2, 2);
    w.setRules([rule('if(ctx.tick > 0) throw new Error("broken."); p.addAccel(60,0);'),
      { ...rule('p.addAccel(0,60);'), id: 'healthy' }]);
    w.step(3); expect(w.tick).toBe(3); expect(w.store.velX[0]).toBe(1); expect(w.store.velY[0]).toBe(3);
    expect(w.getRuleDiagnostics().test).toBe('[运行错误] broken');
    const diag = w.getRuleDiagnostics(); diag.test = 'changed'; expect(w.getRuleDiagnostics().test).not.toBe('changed');
    w.setRules([rule('p.addAccel(60,0);')]); expect(w.getRuleDiagnostics()).toEqual({});
  });
  it('enforces the loop budget at runtime as well as compilation', () => {
    const w = world(2, 1); w.setRules([rule('if(ctx.tick > 0) { while(true) {} }')]);
    expect(w.getRuleDiagnostics()).toEqual({}); w.step(3);
    expect(w.tick).toBe(3); expect(w.getRuleDiagnostics().test).toContain('[运行错误] [BUDGET]');
  });
  it('retains compile diagnostics and skips disabled rules', () => {
    const w = world(2, 1); w.setRules([rule('noSuchVariable()'), { ...rule('p.addAccel(60,0);'), id: 'off', enabled: false }]);
    expect(w.getRuleDiagnostics().test).toContain('noSuchVariable'); w.step(); expect(w.store.velX[0]).toBe(0);
  });
  it('uses semi-implicit integration, delta velocity, damping and speed clamp', () => {
    const w = world(3, 1); w.setConfig({ dt: 0.5, damping: 0.2, maxSpeed: 100 });
    w.setRules([rule('p.addAccel(4,0,0);p.addVel(2,0,0);')]); w.step();
    expect(w.store.velX[0]).toBeCloseTo(3.6); expect(w.store.posX[0]).toBeCloseTo(1.8);
    w.setConfig({ maxSpeed: 1 }); w.step(); expect(w.store.velX[0]).toBeCloseTo(1);
    expect(w.time).toBe(1);
  });
  it.each(['wrap', 'bounce'] as const)('handles %s boundaries including large overshoots', boundary => {
    const w = world(3, 1); w.setConfig({ boundary, dt: 1, damping: 0, maxSpeed: 10000,
      bounds: { halfW: 10, halfH: 10, halfD: 10 } });
    w.store.posX[0] = 9; w.store.posY[0] = -9; w.store.posZ[0] = 9;
    w.store.velX[0] = 4; w.store.velY[0] = -4; w.store.velZ[0] = 4; w.step();
    expect(w.store.posX[0]).toBeCloseTo(boundary === 'wrap' ? -7 : 7);
    expect(w.store.posY[0]).toBeCloseTo(boundary === 'wrap' ? 7 : -7);
    expect(w.store.velX[0]).toBeCloseTo(boundary === 'wrap' ? 4 : -3.6);
    w.store.velX[0] = 1000; w.step();
    expect(Math.abs(w.store.posX[0])).toBeLessThanOrEqual(10);
    expect(Number.isFinite(w.store.velX[0])).toBe(true);
  });
  it('sanitizes corrupted state instead of propagating NaN', () => {
    const w = world(3, 1); w.store.velX[0] = NaN; w.store.posY[0] = Infinity; w.step();
    expect(Array.from(w.buildSnapshot().positions).every(Number.isFinite)).toBe(true);
    expect(w.store.velX[0]).toBe(0);
  });
  it('switches dimensions with reproducible unflattening, then enforces 2D', () => {
    const w = world(2, 20), v = world(2, 20);
    w.setConfig({ dim: 3 }); v.setConfig({ dim: 3 });
    const zs = Array.from(w.store.posZ.subarray(0, 20));
    expect(zs).toEqual(Array.from(v.store.posZ.subarray(0, 20)));
    expect(zs.some(z => z !== 0)).toBe(true); expect(zs.every(z => Math.abs(z) <= 220 * 0.35)).toBe(true);
    w.setRules([rule('p.addAccel(0,0,100);p.addVel(0,0,5);')]); w.step();
    w.setConfig({ dim: 2 });
    for (let i = 0; i < 20; i++) expect([w.store.posZ[i], w.store.velZ[i], w.store.accZ[i], w.store.dvZ[i]]).toEqual([0, 0, 0, 0]);
  });
  it('reseeds on count and seed changes and resets reproducibly', () => {
    const w = new SimulationWorld({ count: 4 }); const original = w.buildSnapshot().positions;
    w.step(3); w.reset(); expect(w.buildSnapshot().positions).toEqual(original); expect(w.tick).toBe(0);
    w.setSelection([1]); w.setConfig({ count: 6 }); expect(w.store.count).toBe(6); expect(w.store.selected[1]).toBe(0);
    w.setConfig({ seed: 99 }); const changed = w.buildSnapshot().positions;
    w.setConfig({ count: 4, seed: 42 }); expect(w.buildSnapshot().positions).toEqual(original);
    expect(changed.slice(0, 12)).not.toEqual(original);
  });
  it('manages additive/replacement selection and returns independent packed snapshots', () => {
    const w = world(2, 4); w.setSelection([0, 1, -1, 9, 0.5]); w.setSelection([3], true);
    const frame = w.buildSnapshot(47); expect(frame.selectedCount).toBe(3); expect(frame.fps).toBe(47);
    expect(frame.positions.length).toBe(12); expect(frame.colors.length).toBe(12);
    frame.positions[0] = 999; frame.bounds.halfW = 1;
    expect(w.store.posX[0]).toBe(0); expect(w.getConfig().bounds.halfW).toBe(300);
    w.setSelection([2]); expect(w.buildSnapshot().selectedCount).toBe(1);
    w.clearSelection(); expect(w.buildSnapshot().selectedCount).toBe(0);
  });
  it('allows zero particles and rejects invalid config atomically', () => {
    const w = world(2, 0); w.step(); const frame = w.buildSnapshot();
    expect(frame.positions.length).toBe(0); expect(Object.values(frame.metrics)).toEqual([0, 0, 0, 0]);
    const before = w.getConfig();
    for (const invalid of [{ count: -1 }, { count: 65537 }, { dt: 0 }, { cellSize: NaN }, { damping: -1 }, { dim: 3 as const, bounds: { halfW: 2, halfH: 2, halfD: 0 } }]) {
      expect(() => w.setConfig(invalid)).toThrow(); expect(w.getConfig()).toEqual(before);
    }
    expect(() => w.step(-1)).toThrow(); expect(() => w.step(0.5)).toThrow();
  });
});

describe('emergence metrics and instance colors', () => {
  it('computes polarization and mean speed including stationary particles', () => {
    const { store, grid, build } = api(3, 3); store.velX.set([3, 0, 0]); store.velY.set([0, 4, 0]); build();
    const metrics = computeEmergenceMetrics(store, grid, 1);
    expect(metrics.meanSpeed).toBeCloseTo(7 / 3); expect(metrics.polarization).toBeCloseTo(Math.sqrt(2) / 3);
    expect(metrics.avgNeighbors).toBe(2); expect(Array.from(store.localDensity.subarray(0, 3))).toEqual([2, 2, 2]);
    store.velX.fill(0); store.velY.fill(0); expect(computeEmergenceMetrics(store, grid, 1).polarization).toBe(0);
    store.velX.set([3, 3, 3]); expect(computeEmergenceMetrics(store, grid, 1).polarization).toBe(1);
    store.velX.set([3, -3, 0]); expect(computeEmergenceMetrics(store, grid, 1).polarization).toBe(0);
  });
  it('measures occupancy variance over the entire active grid including empty cells', () => {
    const { store, config, grid } = api(2, 4);
    const b = { halfW: 10, halfH: 10, halfD: 10 };
    store.posX.set([-5, 5, -5, 5]); store.posY.set([-5, -5, 5, 5]);
    grid.build(store, 10, 2, 'bounce', b);
    expect(computeEmergenceMetrics(store, grid, 2).clusterIndex).toBe(0);
    store.posX.fill(-5); store.posY.fill(-5); grid.build(store, 10, 2, config.boundary, b);
    expect(computeEmergenceMetrics(store, grid, 2).clusterIndex).toBe(3);
  });
  it('has a near-one Poisson gas index for seeded random occupancy', () => {
    const store = new ParticleStore(12000), grid = new SpatialHashGrid(12000);
    const b = { halfW: 500, halfH: 500, halfD: 500 };
    store.resetSeeded(10000, 4242, 2, b, 0); grid.build(store, 25, 2, 'wrap', b);
    const index = computeEmergenceMetrics(store, grid, 3).clusterIndex;
    expect(index).toBeGreaterThan(0.85); expect(index).toBeLessThan(1.15);
  });
  it('populates density for every particle above 4000 without truncating neighbor counts', () => {
    const w = world(2, 4100); w.store.localDensity.fill(-1); const frame = w.buildSnapshot();
    expect(frame.metrics.avgNeighbors).toBe(4099);
    expect(Array.from(w.store.localDensity.subarray(0, 4100)).every(n => n === 4099)).toBe(true);
  });
  it('rebuilds snapshot grid after integration rather than using stale cell lists', () => {
    const w = world(2, 2); w.store.posX.set([-100, 100]); w.store.velX.set([100, -100]);
    w.setConfig({ dt: 1 }); w.step(); expect(w.buildSnapshot().metrics.avgNeighbors).toBe(1);
  });
  it('encodes group RGB, ordered speed/density ramps and selected highlights', () => {
    const { store } = api(3, 4); store.group.set([0, 1, 2, 3]);
    const groups = GROUP_PALETTE.map((color, i) => ({ name: `G${i}`, color, ratio: 1 }));
    const colors = new Float32Array(14).fill(-1); encodeInstanceColors(store, 'group', colors, groups);
    expect(colors[0]).toBeCloseTo(0x38 / 255); expect(colors[1]).toBeCloseTo(0xbd / 255); expect(colors[2]).toBeCloseTo(0xf8 / 255);
    expect(new Set([colors[0], colors[3], colors[6], colors[9]]).size).toBe(4); expect(colors[12]).toBe(-1);
    const original = colors.slice(); store.selected.fill(1); encodeInstanceColors(store, 'group', colors, groups);
    for (let i = 0; i < 4; i++) {
      expect(colors[i*3+1]).toBeGreaterThan(original[i*3+1]); expect(colors[i*3+2]).toBeGreaterThan(original[i*3+2]);
    }
    store.selected.fill(0); store.velX.set([0, 60, 120, 180]); encodeInstanceColors(store, 'speed', colors);
    expect(colors[9]).toBeCloseTo(0xfb / 255 * 0.24375 + 0.75625); expect(colors[0]).toBeLessThan(colors[6]);
    store.localDensity.set([0, 16, 32, 48]); encodeInstanceColors(store, 'density', colors);
    expect(colors[9]).toBeCloseTo(0xa3 / 255 * 0.24375 + 0xfa / 255 * 0.75625);
    expect(colors[10]).toBeCloseTo(0xe6 / 255 * 0.24375 + 0xcc / 255 * 0.75625);
    expect(() => encodeInstanceColors(store, 'group', new Float32Array(3))).toThrow();
  });
  it('returns zero metrics for an empty store', () => {
    const { store, grid } = api(2, 0);
    expect(computeEmergenceMetrics(store, grid, 60)).toEqual({ polarization: 0, meanSpeed: 0, avgNeighbors: 0, clusterIndex: 0 });
  });
});
