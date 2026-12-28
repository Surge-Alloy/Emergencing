import { useCallback, useEffect, useRef } from 'react';
import type { CSSProperties } from 'react';
import type { EmergenceMetrics, FrameSnapshot, WorldConfig } from '../engine/types';
import { formatValue } from '../format';

const METRICS: { key: keyof EmergenceMetrics; label: string; color: string; ceiling?: number }[] = [
  { key: 'polarization', label: '速度对齐序参量', color: '#38bdf8', ceiling: 1 },
  { key: 'avgNeighbors', label: '平均近邻数', color: '#10b981' },
  { key: 'meanSpeed', label: '平均速率', color: '#f59e0b' },
  { key: 'clusterIndex', label: '空间聚集指数', color: '#fb7185' },
];
export class SampleHistory {
  readonly values: number[] = [];
  private tick = -1;
  push(tick: number, value: number): void {
    if (tick < this.tick) this.values.length = 0;
    if (tick === this.tick) return;
    this.tick = tick;
    this.values.push(Number.isFinite(value) ? value : 0);
    if (this.values.length > 240) this.values.shift();
  }
}

function Sparkline({ label, color, ceiling, value, tick }: { label: string; color: string; ceiling?: number; value: number; tick: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const history = useRef(new SampleHistory());
  const draw = useCallback(() => {
    const element = canvas.current;
    if (!element) return;
    try {
      const context = element.getContext('2d');
      if (!context) return;
      const { width, height } = element.getBoundingClientRect();
      if (width <= 0 || height <= 0 || !Number.isFinite(width) || !Number.isFinite(height)) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pixelWidth = Math.max(1, Math.round(width * dpr));
      const pixelHeight = Math.max(1, Math.round(height * dpr));
      if (element.width !== pixelWidth) element.width = pixelWidth;
      if (element.height !== pixelHeight) element.height = pixelHeight;
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.clearRect(0, 0, width, height);
      context.strokeStyle = '#1e293b'; context.lineWidth = 1;
      for (let row = 1; row <= 3; row++) {
        const y = height * row / 4;
        context.beginPath(); context.moveTo(0, y); context.lineTo(width, y); context.stroke();
      }
      const values = history.current.values;
      const max = ceiling ?? Math.max(1, ...values) * 1.1;
      context.strokeStyle = color; context.lineWidth = 1.5; context.beginPath();
      values.forEach((sample, index) => {
        const x = 1 + index / 239 * Math.max(0, width - 2);
        const y = height - 3 - Math.max(0, Math.min(1, sample / max)) * Math.max(0, height - 6);
        if (index === 0) context.moveTo(x, y); else context.lineTo(x, y);
      });
      context.stroke();
    } catch {
      // Canvas support or its backing context may disappear in headless hosts
    }
  }, [color, ceiling]);
  useEffect(() => { history.current.push(tick, value); draw(); }, [tick, value, draw]);
  useEffect(() => {
    const element = canvas.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(draw);
    observer.observe(element);
    return () => observer.disconnect();
  }, [draw]);
  return <section className="metric-card" style={{ '--metric-color': color } as CSSProperties} aria-label={label}>
    <h3>{label}</h3><output>{value.toFixed(3)}</output>
    <canvas ref={canvas} role="img" aria-label={`${label} / 最近 240 步采样曲线`} />
  </section>;
}

export function MetricsPanel({ snapshot, config, onConfig }: {
  snapshot: FrameSnapshot | null; config: WorldConfig; onConfig: (patch: Partial<WorldConfig>) => void;
}) {
  return <footer className="metrics-panel" aria-label="涌现指标与全局物理参数">
    <div className="metric-grid">{METRICS.map(metric => <Sparkline key={metric.key} label={metric.label} color={metric.color} ceiling={metric.ceiling}
      value={snapshot?.metrics[metric.key] ?? 0} tick={snapshot?.tick ?? 0} />)}</div>
    <section className="world-controls" aria-label="全局物理参数">
      <div className="section-label">[全局物理参数]</div>
      <label htmlFor="world-layout">初始布局</label>
      <select id="world-layout" value={config.spawnLayout} onChange={event => onConfig({ spawnLayout: event.target.value as WorldConfig['spawnLayout'] })}>
        <option value="random">[随机分布]</option><option value="grid">[整齐网格]</option><option value="dam">[左侧水柱]</option>
      </select>
      <label htmlFor="world-frequency">演化步频 <output>{formatValue(config.ticksPerSecond)} Hz</output></label>
      <input id="world-frequency" type="range" min={1} max={60} step={1} value={Math.min(60, config.ticksPerSecond)}
        onChange={event => onConfig({ ticksPerSecond: Number(event.target.value) })} />
      <label htmlFor="world-damping">速度阻尼 <output>{formatValue(config.damping)}</output></label>
      <input id="world-damping" type="range" min={0} max={2.5} step={0.01} value={config.damping}
        onChange={event => onConfig({ damping: Number(event.target.value) })} />
      <label htmlFor="world-speed">最大速率 <output>{formatValue(config.maxSpeed)}</output></label>
      <input id="world-speed" type="range" min={20} max={400} step={1} value={config.maxSpeed}
        onChange={event => onConfig({ maxSpeed: Number(event.target.value) })} />
      <div className="seed-row"><span>种子 {config.seed}</span><button onClick={() => onConfig({ seed: config.seed + 1 })}>[换种重排]</button></div>
    </section>
  </footer>;
}

