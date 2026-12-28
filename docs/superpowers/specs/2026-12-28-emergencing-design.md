# Emergencing (Phase 1: JS Rule Engine & Dual-Language Foundation) Design Specification

## 1. Intent & Goals
Build an interactive **2D / 3D Particle Emergence Analyzer** in `D:\zhc\project\Emergencing\` that allows users to define per-particle local and global rules in code (without natural language prompts), assign each rule to all particles or targeted subsets, switch seamlessly between 2D and 3D space, and analyze emergent macro-behaviors quantitatively.

### Goals
- **2D / 3D Unified Simulation**: Seamless live toggle between `[2D]` (`X-Y` plane, `Z = 0`, orthographic pan/zoom + box selection) and `[3D]` (`X-Y-Z` volume, perspective orbit camera + screen-space box selection), sharing an identical `Y`-up coordinate convention so rules like gravity and 8-neighbor centroid steering run unchanged in both dimensions.
- **Flexible Rule Scoping**: Multiple active rules executed per tick; each rule independently targets `[ALL]`, `[GROUPS]` (subset of `G0..G3`), `[SELECTED]` (user-selected particles in viewport), or `[RANGE]` (`startId..endId`).
- **Dual-Language Compiler Foundation (JS Now, DSL Ready)**:
  - Rule code, identifiers, `param()` keys, and preset comments are strictly **ASCII-only** so editing never requires IME switching.
  - Pluggable `RuleCompilerRegistry` supporting `'js' | 'dsl'`. Phase 1 fully implements `'js'` (sandboxed zero-allocation V8 JIT cursor API with live `param()` slider extraction and CodeMirror 6 autocomplete); `'dsl'` adapter slot is cleanly typed and surfaced in architecture for Phase 2.
- **Emergence Quantitative Analysis**: Live metrics computation and time-series sparklines for Polarization (`[0..1]` velocity alignment), Average Neighbors, Mean Speed, and Spatial Cluster Index, alongside `[GROUP]`, `[SPEED]`, and `[DENSITY]` particle color modes.

### Non-Goals (Phase 1)
- Implementing the Phase 2 `EmergenceDSL` parser or WebGPU `WGSL` compute backend (reserved via compiler interface).
- Server backend or cloud persistence (runs 100% locally in browser with `localStorage` rule workspace save/load).

## 2. Strict UI Copy & Visual Conventions
- **Banned characters**: `·` (`\u00B7`), `•` (`\u2022`), `∙` (`\u2219`), `・` (`\u30FB`), `‧` (`\u2027`) are strictly prohibited in all visible UI text, HTML, and CSS. Use `/`, `|`, spaces, or bracket badges (`[2D]`, `[3D]`, `[JS]`, `[ON]`, `[G0]`).
- **Minimal periods**: Chinese full-stop `。` (`\u3002`) is prohibited in UI text; UI labels, headers, buttons, status bars, and descriptions must use crisp, concise phrases without trailing sentence periods.
- **Aesthetic**: High-contrast dark technical laboratory HUD (deep slate/obsidian background, crisp monospace telemetry readouts, pixel-bracket badges `[TAG]`, collapsible/clean side panels maximizing viewport area).

## 3. Core Technical Design

### 3.1 SoA Particle State & Spatial Hash Grid (`src/engine/`)
- `ParticleStore` uses flat typed arrays for capacity `N` (`500` to `15,000`, default `2,500`):
  - Read snapshot: `posX, posY, posZ, velX, velY, velZ, mass` (`Float32Array`), `mem` (`Float32Array` of length `4 * N`), `group` (`Uint8Array`, values `0..3`), `selected` (`Uint8Array`, `0 | 1`).
  - Write accumulators: `accX, accY, accZ, dvX, dvY, dvZ, nextMem` (`Float32Array`).
- `SpatialHashGrid`:
  - Fixed pre-allocated `cellHead: Int32Array` (e.g. prime table size `32749` or bounded 2D/3D grid coordinates hashed via `(ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791)`) and `next: Int32Array(maxN)`.
  - Supports zero-allocation `queryNearest(selfId, x, y, z, k, maxRadius, groupMask, outBuffer)` and `queryWithin(selfId, x, y, z, radius, maxCount, groupMask, outBuffer)` under both `bounce` and `wrap` (toroidal minimum-image) boundary modes.

### 3.2 JavaScript Rule API (`src/rules/`)
Each compiled JS rule wraps user source via `new Function('p', 'ctx', 'param', 'Math', '"use strict";\n' + sanitizedCode)` (shadowing globals like `window`, `self`, `fetch`, `postMessage`, `Function`, `eval` via strict signature parameters set to `undefined` or blocked identifiers).

- **`param(key, defaultVal, min = -100, max = 100, step = 0.1)`**:
  - ASCII `key` matching `/^[a-zA-Z_][a-zA-Z0-9_]*$/`.
  - Dry-run probe collects `RuleParamSpec[]` automatically; live slider edits update parameter map without recompiling code.
- **`p` (`ParticleCursor`)**:
  - Getters: `id`, `group`, `selected`, `x`, `y`, `z`, `vx`, `vy`, `vz`, `mass`, `speed`, `pos`, `vel`
  - Memory: `getMem(slot)`, `setMem(slot, value)` (`slot` in `0..3`)
  - Actions:
    - `addForce(fx, fy, fz = 0)`, `addForceVec(v, scale = 1)`
    - `addAccel(ax, ay, az = 0)`, `addAccelVec(v, scale = 1)`
    - `addVel(dvx, dvy, dvz = 0)`
    - `steerToward(targetVec, gain = 1, maxAccel = 80)`: computes desired offset `(target - pos) * gain`, clamps magnitude to `maxAccel`, adds to acceleration accumulator
    - `steerVelocity(desiredVelVec, gain = 1, maxAccel = 80)`: computes `(desiredVel - vel) * gain` clamped to `maxAccel`
    - `repelFrom(targetVec, strength = 50, minDist = 2)`: pushes away along `pos - targetVec` with inverse-square/softened falloff
    - `damp(rate)`: adds `-vel * rate` to acceleration
- **`ctx` (`RuleContext`)**:
  - Readouts: `dt`, `time`, `tick`, `dim` (`2 | 3`), `count`, `bounds` (`{ halfW, halfH, halfD }`)
  - Group masks: `G0 = 1`, `G1 = 2`, `G2 = 4`, `G3 = 8`, `ALL = 15`
  - Queries:
    - `nearest(k, maxRadius = 120, groupMask = 15): NeighborView`
    - `within(radius, maxCount = 48, groupMask = 15): NeighborView`
  - `NeighborView` (`nb`):
    - `count`
    - `meanPos(): Vec3`, `meanVel(): Vec3`, `separationVec(comfortDist = 12): Vec3`
    - `id(i)`, `dist(i)`, `group(i)`, `x(i)`, `y(i)`, `z(i)`, `vx(i)`, `vy(i)`, `vz(i)`, `dirTo(i): Vec3`
  - Helpers: `vec(x, y, z = 0): Vec3` (ring-buffered scratch pool reset per particle), `rand(): number` (deterministic PRNG).

### 3.3 Worker Simulation & Watchdog Protection
- Simulation runs inside a dedicated Web Worker (`src/worker/sim.worker.ts`) posting packed `Float32Array` render buffers (`positions`, `colors`, `metrics`) via transferable buffers / recycled double buffers at up to 60 Hz.
- Rule compilation runs a 1-particle dry-run probe with an instruction/iteration budget guard or worker watchdog timeout (`> 250ms` per tick aborts active faulty rule, marks rule with `[TIMEOUT]` diagnostic banner, and keeps UI responsive).

### 3.4 Viewport & Workbench UI (`src/components/`)
- **Three.js Unified Viewport**:
  - Renders particles via `THREE.InstancedMesh` (low-poly icosphere in 3D, crisp circle/disc or sphere in 2D) with dynamic per-instance RGB attributes (`[GROUP]`, `[SPEED]`, `[DENSITY]`, with bright highlight ring/tint on `[SELECTED]` particles) plus bounding volume wireframe.
  - Supports `[2D]` (orthographic pan/zoom) and `[3D]` (perspective `OrbitControls`), plus `Shift + Drag` rectangular screen-space selection to populate the `[SELECTED]` particle subset!
- **Rule Workbench Panel**:
  - Preset selector (5 built-in ASCII JS presets including `Nearest-8 Centroid`, `Gravity Fountain Subset`, `Boids 2D/3D`, `Particle Life`, `Predator-Prey`).
  - Rule stack list: add/delete/toggle rules, language badge `[JS]` (plus disabled `[DSL SOON]` indicator tied to compiler registry), Scope selector (`[ALL]`, `[GROUPS]` `G0..G3` toggles, `[SELECTED]`, `[RANGE]`), CodeMirror 6 editor with JS syntax highlighting + custom `p.` / `ctx.` / `nb.` / `param` completions, `[APPLY]` (`Ctrl+Enter`) button, compile status/error line, and live auto-generated `param` sliders.
- **Emergence Analyzer Telemetry Panel**:
  - Live numeric readouts + rolling 240-sample canvas sparklines for `POLARIZATION`, `AVG NEIGHBORS`, `MEAN SPEED`, and `CLUSTER INDEX`.
