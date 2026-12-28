# AGENTS.md - Emergencing Architecture & Engineering Contract

## Project Overview
`Emergencing` is a 2D / 3D Particle Emergence Analyzer running in the browser (`Vite + React + TypeScript + Three.js + CodeMirror 6 + Web Worker`).
Users simulate thousands of particles in 2D or 3D, attach multiple synchronous rules scoped to all particles or specific particle subsets, edit rules live in an ASCII-only code language (Phase 1: JavaScript Rule Mode; Phase 2 reserved: EmergenceDSL via pluggable `RuleCompilerRegistry`), and observe quantitative emergence metrics in real time.

## Non-Negotiable Invariants

### 1. UI Copy, Chinese Localization & Typography Rules (STRICTLY ENFORCED BY TESTS)
- **CHINESE UI & README**: All visible UI labels, buttons, headings, tooltips, status readouts, viewport hints, metric titles, API descriptions, preset display names/summaries, rule card titles, HTML `<title>`, and `README.md` MUST be written in **Chinese** (concise technical Chinese; standard acronyms like `2D`, `3D`, `FPS`, `JS`, `DSL`, `ID`, `G0..G3`, `Y`, `Z`, `Shift`, `Ctrl+Enter`, `WebGL` remain natural).
- **FORBIDDEN CHARACTERS**: Never output middle dot `·` (`\u00B7`), bullet `•` (`\u2022`), or variants (`\u2219`, `\u30FB`, `\u2027`) anywhere in visible UI strings, `README.md`, HTML titles, labels, badges, tooltips, or CSS `content`.
  - Replace all separators with `/`, `|`, spaces, or bracketed tags like `[2D]`, `[3D]`, `[JS 规则]`, `[全部粒子]`, `[G0]`.
- **MINIMAL PERIODS**: Never use Chinese full-stop `。` (`\u3002`) in UI text (`index.html` and `src/`), and avoid trailing periods `.` on UI labels, status messages, banners, descriptions, and tooltips. Prefer concise technical phrases (`步数 120 | 粒子 1800 | 60 FPS | 已选 0`). In `README.md`, also follow concise technical phrasing with minimal periods and zero `·` / `•`.

### 2. ASCII-Only Rule Code & Presets
- Rule code (all built-in presets, code templates, `param('key', ...)` parameter names, and code comments inside rules) MUST be **100% ASCII** (`[\x00-\x7F]`).
- Never use Chinese characters inside rule source code or `param()` keys, so users never have to switch input methods while editing rules.

### 3. Unified 2D / 3D Coordinate & Synchronous Update Contract
- **Unified Y-Up Axis**: Both `2D` and `3D` use `+X` right and `+Y` vertical (`-Y` is downward gravity).
  - In `2D` mode (`dim === 2`), `z = 0`, `vz = 0`, `az = 0` are strictly enforced after rule evaluation and integration.
  - In `3D` mode (`dim === 3`), full `(x, y, z)` volume is active. When switching from flat `2D` (`max |z| < 1e-4`) into `3D`, apply a small deterministic Z unflatten across `[-halfD * 0.35, +halfD * 0.35]` so neighbor vectors acquire non-zero `dz` and 3D emergence unfolds naturally.
- **Synchronous Double-Buffered Tick (No Traversal-Order Bias)**:
  1. Build `O(N)` Uniform Spatial Hash Grid (`Int32Array` `cellHead` + `next`) from read-only state `(posX, posY, posZ, velX, velY, velZ)`.
  2. Clear accumulators `(accX, accY, accZ, dvX, dvY, dvZ)` and reset the per-particle `Vec3` scratch pool before each particle invocation.
  3. Execute enabled rules in order for particles matching each rule's `RuleScope` (`all` | `groups` | `selected` | `range`). Rules ONLY read current snapshot buffers and write to accumulators or `nextMem`.
  4. Integrate all particles simultaneously (semi-implicit Euler + damping + maxSpeed clamp + boundary mode `wrap` | `bounce`), then compute emergence metrics (`polarization`, `avgNeighbors`, `meanSpeed`, `clusterIndex`).

### 4. Pluggable Dual-Language Compiler Architecture
- `src/rules/types.ts` and `src/rules/registry.ts` MUST define a language-agnostic `RuleCompilerPlugin` interface (`language: 'js' | 'dsl'`) producing a compiled `ExecutableRule` + extracted `RuleParamSpec[]` + diagnostics.
- Phase 1 ships full `JsRuleCompiler` and reserves `dsl` registration cleanly so Phase 2 (`EmergenceDSL`) plugs in without refactoring simulation or UI state.
