# Emergencing (Phase 1: JS Rule Mode & 2D/3D Analyzer) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the local browser-based 2D/3D Particle Emergence Analyzer in `D:\zhc\project\Emergencing\` with an ASCII-only JavaScript rule engine (and pluggable DSL compiler interface), subset/global particle rule scoping, Web Worker synchronous physics, Three.js 2D/3D viewport, CodeMirror 6 rule workbench, and live emergence metrics.

**Architecture:** Structure-of-Arrays (`Float32Array` / `Uint8Array`) particle state and an `O(N)` `Int32Array` uniform spatial hash grid run synchronously inside a dedicated Web Worker (`SimWorld`), driven by a zero-allocation flyweight JS rule cursor (`p`, `ctx`, `param`) registered through a language-agnostic `RuleCompilerRegistry` (`'js' | 'dsl'`). The React + Three.js + CodeMirror 6 main thread exchanges transferable frame buffers with the Worker (protected by an infinite-loop watchdog) and renders instanced 2D/3D views plus rolling emergence telemetry.

**Tech Stack:** TypeScript 5, Vite 6, React 19, Three.js (`InstancedMesh`, `OrthographicCamera`, `PerspectiveCamera`, `OrbitControls`), CodeMirror 6 (`@codemirror/lang-javascript`, `@codemirror/autocomplete`, `@codemirror/theme-one-dark`), Web Workers, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-28-emergencing-design.md`

## Global Constraints

- All code and project files live inside `D:\zhc\project\Emergencing\`.
- **UI Copy Forbidden Characters**: Zero occurrences of `·` (`\u00B7`), `•` (`\u2022`), `∙` (`\u2219`), `・` (`\u30FB`), or `‧` (`\u2027`) in any HTML, CSS, or TS/TSX file under `index.html` and `src/`. Use `/`, `|`, spaces, or bracket tags `[TAG]` instead.
- **UI Copy Minimal Periods**: Zero occurrences of Chinese period `。` (`\u3002`) in `index.html` and `src/`, and no trailing `.` on visible UI labels, buttons, banners, tooltips, or preset descriptions.
- **ASCII-Only Rule Language**: Rule source code, `param(key, ...)` keys, and built-in preset rule strings must be 100% 7-bit ASCII (`/^[\x00-\x7F]*$/`). Non-ASCII characters in rule source must trigger a compile error diagnostic.
- **Unified Y-Up 2D/3D Coordinates**: `+X` right, `+Y` up (`-Y` downward gravity). In `2D` mode (`dim === 2`), `z === 0`, `vz === 0`, `az === 0` at all times. Switching `2D -> 3D` when `max(|z|) < 1e-4` deterministically scatters `z` across `[-halfD * 0.35, +halfD * 0.35]`.
- **Pluggable Dual-Language Registry**: `RuleLanguage = 'js' | 'dsl'` must route through `RuleCompilerRegistry`; `'js'` is fully operational and `'dsl'` is registered as a Phase 2 placeholder returning diagnostic `[DSL] COMPILER RESERVED FOR PHASE 2`.

## Review Focus

- **Infinite loop in user JS rule (`while (true) {}`)**: Worker stalls must not freeze the browser tab; `SimClient` watchdog (`800ms` heartbeat timeout) terminates and respawns the Worker with the offending rule auto-disabled and flagged `[TIMEOUT] WORKER RESET`.
- **Zero neighbors or coincident particle distance (`dist === 0`)**: `nb.meanPos()` with `nb.count === 0` returns `p.pos` (never `NaN`), and `steerToward` / `repelFrom` / `separationVec` / `Integrator` guard zero-length vectors and sanitize non-finite values so `NaN` never corrupts `ParticleStore`.
- **Toroidal `wrap` boundary centroid calculation across world seams**: `SpatialHashGrid` minimum-image delta `(dx, dy, dz)` must be stored per neighbor so `nb.meanPos()` returns `p.pos + mean(delta)` rather than averaging raw opposite-edge coordinates to `(0, 0, 0)`.
- **Switching `2D -> 3D` from flat `z = 0` plane**: `SimulationWorld.setConfig({ dim: 3 })` unflattens `z` deterministically when `max(|z|) < 1e-4` so 3D forces have non-zero `dz` components immediately.
- **Non-ASCII characters in rule editor or `param()` keys**: `JsRuleCompiler.compile()` rejects non-ASCII source or non-identifier `param` keys with an explicit line-aware ASCII diagnostic.

---

## File Map

- `package.json`, `tsconfig.json`, `vite.config.ts`, `index.html`, `.gitignore`
- `src/engine/types.ts` — Core types (`Dimension`, `BoundaryMode`, `ColorMode`, `Vec3`, `WorldConfig`, `RuleScope`, `RuleSpec`, `RuleParamSpec`, `EmergenceMetrics`, `FrameSnapshot`)
- `src/engine/vecPool.ts` — Zero-allocation resettable per-particle `Vec3` ring/stack pool with safe vector math methods
- `src/engine/particleStore.ts` — SoA typed-array particle buffers, seeded `mulberry32` spawn, 2D `z` clamp & 3D `unflattenZ`
- `src/engine/spatialGrid.ts` — `O(N)` `Int32Array` spatial hash grid supporting 2D/3D `queryNearest` and `queryWithin` with `bounce` & toroidal `wrap` minimum-image deltas and `groupMask`
- `src/engine/metrics.ts` — `computeEmergenceMetrics` (`polarization`, `avgNeighbors`, `meanSpeed`, `clusterIndex`) and instance RGB color encoder (`group` | `speed` | `density` + `selected` highlight)
- `src/engine/world.ts` — Synchronous double-buffered `SimulationWorld` (`step`, rule scoping, semi-implicit Euler integration, `NaN` guard, snapshot export)
- `src/rules/types.ts` — `RuleLanguage`, `RuleCompileResult`, `ExecutableRule`, `RuleCompilerPlugin`
- `src/rules/registry.ts` — `RuleCompilerRegistry` registering `'js'` and placeholder `'dsl'`
- `src/rules/jsCompiler.ts` — `JsRuleCompiler` (7-bit ASCII validator, global-shadowing sandbox wrapper, dry-run `param()` extractor, `ParticleCursor`, `RuleContext`, `NeighborView`)
- `src/presets/presets.ts` — 5 curated 100% ASCII JS emergence presets (`nearest8-cohesion`, `gravity-fountain`, `boids-flocking`, `particle-life`, `predator-prey`)
- `src/worker/protocol.ts` — Typed Worker messages (`MainToWorkerMsg`, `WorkerToMainMsg`)
- `src/worker/sim.worker.ts` — Dedicated Web Worker loop posting transferable `FrameSnapshot` buffers
- `src/worker/simClient.ts` — Main-thread Worker controller with `800ms` watchdog auto-recovery on infinite loops
- `src/components/ViewportCanvas.tsx` — Three.js 2D (`OrthographicCamera`) / 3D (`PerspectiveCamera` + `OrbitControls`) `InstancedMesh` renderer + `Shift + Drag` marquee particle selection
- `src/components/CodeEditor.tsx` — CodeMirror 6 JS editor with custom `p.` / `ctx.` / `nb.` / `param` completions and `Ctrl+Enter` apply
- `src/components/TopBar.tsx` — Simulation HUD controls (`[2D]` / `[3D]`, `[PLAY]` / `[PAUSE]`, `[STEP]`, `[RESET]`, presets, particle count, boundary, color mode, FPS)
- `src/components/RuleWorkbench.tsx` — Rule stack cards, `[JS]` / `[DSL PHASE-2]` language selector, `[ALL]` / `[GROUPS]` / `[SELECTED]` / `[RANGE]` scope controls, live `param` sliders, diagnostics
- `src/components/MetricsPanel.tsx` — Live order-parameter readouts and rolling canvas sparklines
- `src/App.tsx`, `src/main.tsx`, `src/styles.css` — Technical lab layout & state wiring
- `tests/spatialGrid.test.ts` — Brute-force equivalence & toroidal wrap tests for `SpatialHashGrid` and `ParticleStore`
- `tests/rulesAndWorld.test.ts` — JS compiler, ASCII validation, 8-neighbor cohesion, gravity 2D/3D invariance, subset scoping, synchronous order invariance, presets
- `tests/uiCopyCompliance.test.ts` — Automated scan enforcing zero forbidden middle dots, zero `。`, and 100% ASCII preset rules

---

### Task 1: Project Scaffold, SoA Particle Store & 2D/3D Spatial Hash Grid

**Files:**
- Create: `package.json`, `tsconfig.json`, `vite.config.ts`, `index.html`, `.gitignore`
- Create: `src/engine/types.ts`, `src/engine/vecPool.ts`, `src/engine/particleStore.ts`, `src/engine/spatialGrid.ts`
- Test: `tests/spatialGrid.test.ts`

**Interfaces:**
- Produces:
  - `Dimension = 2 | 3`, `BoundaryMode = 'wrap' | 'bounce'`, `ColorMode = 'group' | 'speed' | 'density'`
  - `WorldBounds { halfW: number; halfH: number; halfD: number }`
  - `PooledVec3 { x: number; y: number; z: number; add(v: Vec3Like): PooledVec3; sub(v: Vec3Like): PooledVec3; scale(s: number): PooledVec3; len(): number; norm(): PooledVec3; limit(max: number): PooledVec3 }`
  - `VecPool { reset(): void; alloc(x?: number, y?: number, z?: number): PooledVec3 }`
  - `ParticleStore` (`count`, `posX/Y/Z`, `velX/Y/Z`, `accX/Y/Z`, `dvX/Y/Z`, `mass`, `mem`, `nextMem`, `group`, `selected`, `localDensity`, `resetSeeded(seed, dim, bounds, groupWeights?)`, `clearAccumulators()`, `enforce2D()`, `unflattenZIfFlat(halfD, seed)`)
  - `NeighborBuffer` (`count`, `ids: Int32Array`, `distSq: Float32Array`, `dx: Float32Array`, `dy: Float32Array`, `dz: Float32Array`) — where `(dx, dy, dz)` is the vector **from `self` to `neighbor`** under active boundary mode (`bounce` direct difference or `wrap` minimum-image difference!)
  - `SpatialHashGrid` (`build(store, cellSize, dim, boundary, bounds)`, `queryNearest(store, selfId, k, maxRadius, groupMask, out)`, `queryWithin(store, selfId, radius, maxCount, groupMask, out)`)

- [ ] **Step 1: Scaffold `package.json`, `tsconfig.json`, `vite.config.ts`, `index.html`, `.gitignore` and install dependencies**
  - Include scripts `"dev": "vite"`, `"build": "tsc -b && vite build"`, `"test": "vitest run"`.
  - Ensure `index.html` `<title>` is `EMERGENCING // 2D 3D PARTICLE ANALYZER` (no forbidden dots).

- [ ] **Step 2: Write failing spatial grid & particle store tests in `tests/spatialGrid.test.ts`**
  - Test `queryNearest` (`k = 8`, `maxRadius = 180`) matches brute-force sorted distances 100% across 400 random particles in both `dim = 2` and `dim = 3`.
  - Test `wrap` boundary mode finds a neighbor across the `+halfW` / `-halfW` seam (`x = 295` and `x = -295` with `halfW = 300` -> `dx = +10`, `dist = 10`).
  - Test `groupMask` (`1 << 2`) returns only particles with `group === 2`.
  - Test `unflattenZIfFlat` leaves already-3D distributions intact but spreads `z === 0` particles across `[-halfD * 0.35, +halfD * 0.35]`.

- [ ] **Step 3: Implement `types.ts`, `vecPool.ts`, `particleStore.ts`, and `spatialGrid.ts`**
  - In `SpatialHashGrid`, expand shell search radius cleanly up to `Math.ceil(maxRadius / cellSize)` cells so `queryNearest` is exact within `maxRadius` while keeping zero heap allocations per query (pre-allocate `NeighborBuffer` max capacity `128` using linear insertion sort for small `k <= 32`).

- [ ] **Step 4: Run `npm test` and verify Task 1 passes**
  - Run: `npm test`
  - Expected: PASS (`tests/spatialGrid.test.ts` green, 0 errors).

- [ ] **Step 5: Commit Task 1**
  - Commit message: `feat(engine): add SoA particle store and 2D/3D spatial hash grid`

---

### Task 2: Dual-Language Rule Registry, JS Rule Compiler, Synchronous World & Presets

**Files:**
- Create: `src/rules/types.ts`, `src/rules/registry.ts`, `src/rules/jsCompiler.ts`
- Create: `src/engine/metrics.ts`, `src/engine/world.ts`, `src/presets/presets.ts`
- Test: `tests/rulesAndWorld.test.ts`

**Interfaces:**
- Consumes: Task 1 `ParticleStore`, `SpatialHashGrid`, `VecPool`, `NeighborBuffer`, ` types.ts`
- Produces:
  - `RuleLanguage = 'js' | 'dsl'`
  - `RuleScope { mode: 'all' | 'groups' | 'selected' | 'range'; groupsMask: number; rangeStart: number; rangeEnd: number }`
  - `RuleParamSpec { key: string; defaultValue: number; min: number; max: number; step: number }`
  - `RuleSpec { id: string; name: string; enabled: boolean; language: RuleLanguage; scope: RuleScope; code: string; paramValues: Record<string, number> }`
  - `RuleCompileResult { ok: boolean; params: RuleParamSpec[]; error?: string; errorLine?: number; execute?: (p: ParticleCursor, ctx: RuleContext, paramLookup: (key: string, def: number) => number) => void }`
  - `createDefaultCompilerRegistry(): RuleCompilerRegistry` (registers `JsRuleCompiler` for `'js'` and Phase 2 stub for `'dsl'`)
  - `SimulationWorld` (`getConfig()`, `setConfig(partial)`, `setRules(rules)`, `updateRuleParams(ruleId, values)`, `setSelection(ids: number[], additive?: boolean)`, `clearSelection()`, `reset()`, `step(substeps?: number)`, `getRuleDiagnostics()`, `buildSnapshot(): FrameSnapshot`)
  - `PRESETS: PresetDefinition[]` (5 pure-ASCII JS presets)

- [ ] **Step 1: Write failing tests in `tests/rulesAndWorld.test.ts`**
  - **8-Neighbor Centroid Rule**: Place 8 neighbors symmetrically around `(20, 10, 0)` and test particle `0` at `(0, 0, 0)` running `const nb = ctx.nearest(8, 100); if (nb.count > 0) p.steerToward(nb.meanPos(), 2.0);` gains positive `+vx, +vy` toward `(20, 10, 0)` in both 2D (`vz === 0`) and 3D.
  - **Toroidal Seam Centroid**: Particle at `x = 295` with 2 neighbors at `x = -295` under `wrap` (`halfW = 300`) computes `nb.meanPos().x > 295` (steers right across seam, NOT left toward `0`!).
  - **Gravity Rule**: `p.addAccel(0, param('g', -9.81, -30, 30), 0)` accelerates `vy` negatively in 2D and 3D while keeping `z === 0` in 2D, and auto-extracts `{ key: 'g', defaultValue: -9.81, min: -30, max: 30 }`.
  - **Subset Scoping & Synchronous Order Invariance**: Rule scoped to `groups` (`G1` only) leaves `G0` untouched; running 5 steps on particle list `[A, B, C]` vs reversed `[C, B, A]` yields identical positions within `1e-5`.
  - **ASCII Guard & DSL Slot**: Chinese characters in JS rule code or `param('重力', -9.8)` fail compilation with `[ASCII ONLY]`; `language: 'dsl'` returns `ok: false` with `[DSL]`.
  - **Preset Sanity**: All 5 presets pass `/^[\x00-\x7F]*$/`, compile cleanly, and step 20 ticks with finite coordinates and finite metrics.

- [ ] **Step 2: Implement `src/rules/*`, `src/engine/metrics.ts`, `src/engine/world.ts`, and `src/presets/presets.ts`**
  - In `JsRuleCompiler`:
    - Validate `/^[\x00-\x7F]*$/` first (report exact 1-based line number of first non-ASCII char).
    - Block dangerous tokens or shadow globals by compiling `new Function('p', 'ctx', 'param', 'Math', 'window', 'self', 'globalThis', 'fetch', 'postMessage', 'Function', 'XMLHttpRequest', '"use strict";\n' + instrumentedCode)` and passing `undefined` for shadowed globals.
    - Instrument loop back-edges or inject a per-invocation loop counter guard (`let __ops = 0;`) on `while`, `for`, and `do` loops (`if (++__ops > 50000) throw new Error('Loop iteration budget exceeded');`) using a lightweight token/regex pass or safe JS wrapper, so even `while(true){}` throws immediately during dry-run and runtime without hanging!
    - Extract `param(key, def, min, max, step)` specs both via dry-run against a dummy inert cursor and regex fallback for calls inside `if (nb.count > 0)` branches!

- [ ] **Step 3: Run `npm test` and verify all Task 1 & Task 2 tests pass**
  - Run: `npm test`
  - Expected: PASS.

- [ ] **Step 4: Commit Task 2**
  - Commit message: `feat(rules): add JS rule compiler, synchronous world, metrics, and ASCII presets`

---

### Task 3: Web Worker Simulation Bridge & Three.js 2D/3D Unified Viewport

**Files:**
- Create: `src/worker/protocol.ts`, `src/worker/sim.worker.ts`, `src/worker/simClient.ts`
- Create: `src/components/ViewportCanvas.tsx`
- Test: `tests/simClientFallback.test.ts`

**Interfaces:**
- Consumes: Task 1 & Task 2 engine, rules, presets
- Produces:
  - `FrameSnapshot { tick: number; dim: Dimension; count: number; bounds: WorldBounds; selectedCount: number; positions: Float32Array; colors: Float32Array; metrics: EmergenceMetrics; diagnostics: Record<string, string>; fps: number }`
  - `SimClient` (`onSnapshot(cb)`, `setPlaying(playing)`, `stepOnce()`, `reset()`, `setConfig(partial)`, `setRules(rules)`, `updateRuleParams(ruleId, values)`, `loadPreset(presetId)`, `selectParticles(ids, additive)`, `clearSelection()`, `dispose()`) with `800ms` Worker watchdog auto-restart fallback
  - `ViewportCanvas` React component (`snapshot`, `dim`, `bounds`, `onBoxSelect(ids: number[], additive: boolean)`)

- [ ] **Step 1: Write unit test `tests/simClientFallback.test.ts` testing protocol serialization & screen-space box selection math**
  - Extract pure helper `findParticlesInScreenRect(positions, count, dim, projectFn, rect)` so 2D/3D marquee selection math is unit-tested deterministically without WebGL context in Node.

- [ ] **Step 2: Implement `protocol.ts`, `sim.worker.ts`, `simClient.ts`, and `ViewportCanvas.tsx`**
  - `ViewportCanvas.tsx` manages a `THREE.WebGLRenderer`, `THREE.Scene`, bounding box wireframe (`THREE.LineSegments`), `THREE.InstancedMesh` (sphere geometry scaled appropriately, `instanceColor` updated directly from `snapshot.colors`), switching smoothly between `THREE.OrthographicCamera` (2D pan via drag + wheel zoom) and `THREE.PerspectiveCamera` + `OrbitControls` (3D orbit/pan/zoom).
  - Holding `Shift + Drag` draws a crisp HUD selection rectangle overlay (`border: 1px solid #38bdf8`) and calls `onBoxSelect` with projected particle IDs inside the rectangle!

- [ ] **Step 3: Run `npm test` and `npx tsc --noEmit` to verify types and tests**
  - Expected: PASS with 0 TypeScript errors.

- [ ] **Step 4: Commit Task 3**
  - Commit message: `feat(viewport): add Web Worker simulation bridge and Three.js 2D/3D viewport`

---

### Task 4: CodeMirror 6 Rule Workbench, Emergence Metrics HUD, App Integration & UI Copy Compliance

**Files:**
- Create: `src/components/CodeEditor.tsx`, `src/components/TopBar.tsx`, `src/components/RuleWorkbench.tsx`, `src/components/MetricsPanel.tsx`
- Create: `src/App.tsx`, `src/main.tsx`, `src/styles.css`
- Test: `tests/uiCopyCompliance.test.ts`

**Interfaces:**
- Consumes: Task 1-3 modules (`SimClient`, `ViewportCanvas`, `PRESETS`, `RuleSpec`, `FrameSnapshot`)
- Produces: Complete runnable web application + automated UI copy & ASCII preset compliance suite

- [ ] **Step 1: Write `tests/uiCopyCompliance.test.ts`**
  - Recursively read `index.html` and all files under `src/`.
  - Assert zero matches for `/[\u00B7\u2022\u2219\u30FB\u2027]/u` (no `·`, `•`, or dot-separator variants anywhere).
  - Assert zero matches for `/\u3002/u` (no Chinese full-stop `。` anywhere).
  - Import `PRESETS` and assert every preset's `rules[i].code` and `rules[i].name` matches `/^[\x00-\x7F]+$/`, and `preset.description` does not end with `.` or `。`.

- [ ] **Step 2: Implement `CodeEditor.tsx`, `TopBar.tsx`, `RuleWorkbench.tsx`, `MetricsPanel.tsx`, `App.tsx`, `main.tsx`, and `styles.css`**
  - `CodeEditor.tsx`: CodeMirror 6 with `@codemirror/lang-javascript`, `@codemirror/theme-one-dark`, custom completion source offering `p.x`, `p.y`, `p.z`, `p.vx`, `p.vy`, `p.vz`, `p.pos`, `p.vel`, `p.group`, `p.selected`, `p.addForce`, `p.addAccel`, `p.addVel`, `p.steerToward`, `p.steerVelocity`, `p.repelFrom`, `p.damp`, `p.getMem`, `p.setMem`, `ctx.nearest`, `ctx.within`, `ctx.vec`, `ctx.rand`, `ctx.dt`, `ctx.dim`, `ctx.G0..G3`, `nb.count`, `nb.meanPos`, `nb.meanVel`, `nb.separationVec`, `param`, and `Mod-Enter` keybinding to trigger rule apply.
  - `RuleWorkbench.tsx`:
    - Displays rule cards with `[ON]/[OFF]`, rule name input, language badge `[JS]` + `[DSL SOON]` selector option showing Phase 2 architecture notice if selected, `[APPLY CTRL+ENTER]` button, delete/add rule buttons.
    - Scope selector buttons: `[ALL]`, `[GROUPS]` (with `[G0] [G1] [G2] [G3]` toggle chips), `[SELECTED]` (showing live selected count + `[SHIFT+DRAG VIEWPORT TO SELECT]` hint + `[CLEAR]` button), `[RANGE]` (`start..end` numeric inputs).
    - Auto-generated live sliders for every extracted `RuleParamSpec` (`[key] value` + range input + numeric readout).
  - `MetricsPanel.tsx`: Rolling 240-frame sparkline canvases + numeric readouts for `POLARIZATION`, `AVG NEIGHBORS`, `MEAN SPEED`, `CLUSTER INDEX`.
  - Aesthetic: Crisp dark laboratory UI (`#090d16` surface, `#111827` panels, `#38bdf8` cyan / `#f59e0b` amber / `#10b981` emerald accents, monospace badges `[2D]`, `[3D]`, `[WRAP]`, `[BOUNCE]`, zero forbidden dots, zero sentence periods).

- [ ] **Step 3: Run full test suite and production build**
  - Run: `npm test && npm run build`
  - Expected: All test suites PASS (`spatialGrid`, `rulesAndWorld`, `simClientFallback`, `uiCopyCompliance`) and `vite build` exits `0`.

- [ ] **Step 4: Commit Task 4**
  - Commit message: `feat(ui): add CodeMirror rule workbench, emergence metrics HUD, and copy compliance tests`
