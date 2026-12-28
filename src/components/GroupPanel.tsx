import type { GroupSpec } from '../engine/types';
import { GROUP_PALETTE, MAX_GROUPS } from '../engine/types';
import { allocateGroupCounts } from '../engine/groups';
import { formatValue } from '../format';

export function GroupPanel({ groups, count, onChange }: {
  groups: GroupSpec[]; count: number; onChange: (groups: GroupSpec[]) => void;
}) {
  const counts = allocateGroupCounts(count, groups);
  const max = Math.max(...groups.map(g => g.ratio));
  const sum = groups.reduce((total, g) => total + (max > 0 ? g.ratio / max : 1), 0);
  const percentages = groups.map(g => (max > 0 ? g.ratio / max : 1) / sum * 100);
  const change = (i: number, patch: Partial<GroupSpec>) => onChange(groups.map((g, id) => id === i ? { ...g, ...patch } : { ...g }));
  return <section className="group-panel" aria-label="粒子分组与占比">
    <div className="group-panel-header"><h2>[粒子分组与占比]</h2><span>共 {groups.length} 组</span>
      <button disabled={groups.length >= MAX_GROUPS} onClick={() => onChange([...groups,
        { name: `G${groups.length} 族群`, color: GROUP_PALETTE[groups.length], ratio: 25 }])}>[+ 新增分组]</button>
      <button disabled={groups.length <= 1} onClick={() => onChange(groups.slice(0, -1))}>[- 减少分组]</button>
      <button onClick={() => onChange(groups.map(g => ({ ...g, ratio: 100 / groups.length })))}>[均分占比]</button>
    </div>
    <div className="proportion-bar" role="img" aria-label="分组占比总览">{groups.map((g, i) =>
      <span key={i} style={{ width: `${percentages[i]}%`, background: g.color }} title={`G${i} / ${formatValue(percentages[i])}%`} />)}</div>
    {groups.map((g, i) => <div className="group-ratio-row" key={i}>
      <input aria-label={`G${i} 颜色`} type="color" value={g.color} onChange={event => change(i, { color: event.target.value })} />
      <span style={{ color: g.color }}>[G{i}]</span>
      <input aria-label={`G${i} 占比`} type="range" min={0} max={100} step={1} value={Math.min(100, g.ratio)}
        onChange={event => change(i, { ratio: Number(event.target.value) })} />
      <output>{formatValue(percentages[i])}% / {counts[i]}</output>
    </div>)}
  </section>;
}
