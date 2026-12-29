import type { RuleKind } from '../engine/types';

export interface DslDraft {
  name: string;
  kind: RuleKind;
  code: string;
}

export const cohesion: DslDraft = {
  name: '八邻域凝聚与软核排斥', kind: 'motion',
  code: `param radius = 100 [20 .. 200 : 1] # 搜索最近八个邻居的半径
param gain = 1.2 [0 .. 5 : 0.05] # 向邻居质心靠拢的强度
param push = 120 [0 .. 360 : 5] # 近距离排斥强度
let nb = nearest(8, radius)
if nb.count > 0 {
  steer(nb.mean_pos, gain, 65)
  accel += nb.separation * push
}
damp(0.12)`,
};

export const rainbow: DslDraft = {
  name: '速率与质心距离彩虹着色', kind: 'color',
  code: `param span = 280 [20 .. 800 : 5] # 从质心到外缘的渐变距离
param cruise = 100 [10 .. 240 : 5] # 粒子达到最大亮度的速率
let t = clamp(dist(pos, center) / span, 0, 1)
let v = clamp(speed / cruise, 0, 1)
color = hsl(280 - 260 * t, 0.88, 0.42 + 0.26 * v)
scale = 0.7 + 0.6 * v`,
};

export const DSL_EXAMPLES: DslDraft[] = [
  cohesion,
  {
    name: '三维叉积旋涡场', kind: 'motion',
    code: `param orbit = 90 [10 .. 180 : 5] # 绕倾斜轴旋转的目标速率
param pull = 0.35 [0 .. 2 : 0.05] # 向场域中心回拉的强度
let axis = norm(vec(0, 0.4, 1))
let tangent = norm(cross(axis, pos))
align(tangent * orbit, 1.8, 120)
accel -= pos * pull`,
  },
  rainbow,
];
