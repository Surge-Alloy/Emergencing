import { SimulationWorld } from '../engine/world';
import { conciseDiagnostic } from '../rules/jsCompiler';
import type { MainToWorkerMsg, WorkerToMainMsg } from './protocol';

// Keep the worker build compatible with the project's DOM TypeScript library.
const scope = self as unknown as {
  onmessage: ((event: MessageEvent<MainToWorkerMsg>) => void) | null;
  postMessage(message: WorkerToMainMsg, transfer?: Transferable[]): void;
};
let world = new SimulationWorld();
let playing = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let lastFrame: number | undefined;
let fps = 0;

function emitSnapshot(): void {
  const snapshot = world.buildSnapshot(playing ? fps : 0);
  scope.postMessage({ type: 'snapshot', snapshot, paramSpecs: world.getCompiledParamSpecs(), config: world.getConfig() },
    [snapshot.positions.buffer, snapshot.colors.buffer, snapshot.scales.buffer]);
}
function emitRulesMeta(): void {
  scope.postMessage({ type: 'rulesMeta', paramSpecs: world.getCompiledParamSpecs(), diagnostics: world.getRuleDiagnostics() });
}
function reportError(error: unknown): void {
  scope.postMessage({ type: 'error', message: conciseDiagnostic(error) });
}
function intervalMs(): number { return Math.max(8, Math.round(1000 / Math.max(1, world.getConfig().ticksPerSecond))); }
function schedule(delay = intervalMs()): void {
  if (!playing || timer !== undefined) return;
  timer = setTimeout(() => {
    timer = undefined;
    const start = performance.now();
    if (lastFrame !== undefined && start > lastFrame) {
      const measured = 1000 / (start - lastFrame);
      fps = fps === 0 ? measured : fps * 0.85 + measured * 0.15;
    }
    lastFrame = start;
    try { world.step(); emitSnapshot(); }
    catch (error) { playing = false; reportError(error); }
    // Schedule only after the preceding step and transfer finish, never catch up.
    schedule(Math.max(0, intervalMs() - (performance.now() - start)));
  }, delay);
}
function setPlaying(next: boolean): void {
  playing = next;
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined; lastFrame = undefined; fps = 0;
  schedule();
}

scope.onmessage = ({ data }) => {
  try {
    switch (data.type) {
      case 'init':
        setPlaying(false);
        world = new SimulationWorld(data.config);
        world.setRules(data.rules);
        setPlaying(data.playing);
        emitSnapshot();
        break;
      case 'setPlaying': setPlaying(data.playing); break;
      case 'stepOnce': world.step(data.substeps ?? 1); emitSnapshot(); break;
      case 'reset': world.reset(); emitSnapshot(); break;
      case 'setConfig': world.setConfig(data.config); if (data.config.ticksPerSecond !== undefined) setPlaying(playing); emitSnapshot(); break;
      case 'setSelection': world.setSelection(data.ids, data.additive); emitSnapshot(); break;
      case 'clearSelection': world.clearSelection(); emitSnapshot(); break;
      case 'setRules':
        world.setRules(data.rules); emitRulesMeta();
        if (!playing) emitSnapshot();
        break;
      case 'updateRuleParams':
        world.updateRuleParams(data.ruleId, data.values); emitRulesMeta();
        if (!playing) emitSnapshot();
        break;
    }
  } catch (error) { reportError(error); }
};
