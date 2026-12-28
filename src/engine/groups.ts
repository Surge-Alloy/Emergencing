import { MAX_GROUPS, type GroupSpec } from './types';

export function validGroups(value: unknown): value is GroupSpec[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= MAX_GROUPS && value.every(g =>
    g && typeof g.name === 'string' && g.name.length <= 100 &&
    !/[\x00-\x1F\x7F\u00B7\u2022\u2219\u30FB\u2027\u3002]|\.\s*$/u.test(g.name) &&
    typeof g.color === 'string' && /^#[0-9a-f]{6}$/i.test(g.color) &&
    typeof g.ratio === 'number' && Number.isFinite(g.ratio) && g.ratio >= 0);
}

/** Shared by the store and the panel so displayed counts are exact */
export function allocateGroupCounts(count: number, groups: readonly GroupSpec[]): number[] {
  if (!validGroups(groups)) throw new RangeError('分组须为 1 到 8 组且占比非负');
  const max = Math.max(...groups.map(g => g.ratio));
  const weights = groups.map(g => max > 0 ? g.ratio / max : 1);
  const sum = weights.reduce((a, b) => a + b, 0);
  const exact = weights.map(w => count * w / sum);
  const counts = exact.map(Math.floor);
  const order = exact.map((n, i) => ({ i, remainder: n - counts[i] }))
    .sort((a, b) => b.remainder - a.remainder || a.i - b.i);
  const remaining = count - counts.reduce((a, b) => a + b, 0);
  for (let i = 0; i < remaining; i++) counts[order[i].i]++;
  return counts;
}
