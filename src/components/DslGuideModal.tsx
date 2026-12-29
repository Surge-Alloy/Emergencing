import { useState } from 'react';
import { DSL_EXAMPLES, type DslDraft } from '../rules/dslExamples';
import { DslDialog } from './DslDialog';

const sections = [
  {
    title: '快速上手与执行模型',
    lines: [
      '运动规则对每个粒子读取同一帧的只读位置与速度快照，累加动作后由引擎双缓冲同步积分，再用颜色规则设置显示效果',
      'X 轴向右，Y 轴向上，向下的重力可写 accel.y -= 9.8，2D 自动锁定 Z = 0',
      '代码与参数名使用纯英文 ASCII，免切输入法即可编写，中文说明写在 #、// 或 /* */ 注释里',
    ],
  },
  {
    title: '参数声明与热调注释',
    lines: [
      'param name = default [min .. max : step] # 中文说明',
      '在顶层声明参数，应用后自动生成滑块，拖动即可免重编译热调，行尾注释优先，也可把说明单独写在紧邻的上一行',
      '# 邻域搜索半径\nparam radius = 90 [10 .. 180 : 1]\nparam gain = 1.2 [0 .. 5 : 0.1] # 凝聚强度',
    ],
  },
  {
    title: '数据类型与三维向量',
    lines: [
      'num 数值 / vec3 三维向量 / bool 布尔值 / color 颜色，let 声明局部变量并推断类型',
      'vec(x, y, z) 构造向量，两个向量可逐分量加减乘，向量可乘除标量，例如 let drift = (center - pos) / 2',
      '.x .y .z 读取分量，.len 取长度，.len_sq 取长度平方，.norm 取单位向量',
      '用 dot(a, b) 求点积，cross(a, b) 求叉积，limit(v, max_len) 限制长度，lerp(a, b, t) 线性插值',
    ],
  },
  {
    title: '粒子与全局只读符号',
    lines: [
      'pos 位置 / vel 速度 / x, y, z 坐标 / vx, vy, vz 速度分量 / speed 速率 / mass 质量 / id 编号 / group 组号 / selected 选中状态',
      'dt 积分步长 / time 仿真时间 / tick 步数 / dim 维度 / count 总数 / pitch 网格间距',
      'center 质心 / mean_vel 平均速度 / group_center(group) 分组质心 / bounds 边界半尺寸 / half_w, half_h, half_d 半宽、半高、半深',
      'G0..G7 是分组位掩码，可用 G0 | G1 合并，ALL 匹配所有分组',
    ],
  },
  {
    title: '邻域查询与循环',
    lines: [
      'within(radius, max_count, mask) 搜索半径内至多指定数量的粒子，nearest(k, radius, mask) 取半径内最近的 k 个邻居',
      'let nb = within(40, 24, ALL) 创建邻居集，流式聚合可读 nb.count 数量、nb.mean_pos 平均位置、nb.mean_vel 平均速度、nb.separation 分离向量',
      'for n in nb { accel -= n.dir } 逐个访问邻居，可读 n.dist 距离、n.dir 方向、n.pos 位置、n.vel 速度、n.offset 位移、n.group 组号、n.id 编号、n.mem[0..3] 记忆',
      'for i in 0 .. 8 遍历 0 到 7，不含上界，单粒子单次执行受 50000 步循环预算保护',
    ],
  },
  {
    title: '动作输出与跨帧记忆',
    lines: [
      'accel += vec(1, 0, 0) 叠加加速度，force 叠加按质量换算的力，vel_delta 叠加速度增量',
      'steer(target, gain, max_accel) 趋向位置 / align(velocity, gain, max_accel) 对齐速度 / repel(target, strength, min_dist) 排斥 / damp(rate) 阻尼',
      'color = rgb(56, 189, 248) 使用 0 到 255 分量，也可写 color = hsl(200, 0.8, 0.6) 或 color = color01(0.2, 0.7, 1)，scale 控制显示倍率',
      'mem[0..3] 是每粒子的四个跨帧记忆槽，运动规则可用 mem[0] += dt 累计时间，同一轮邻居读取旧值，本轮结束后同步提交',
    ],
  },
];

export function DslGuideModal({ onClose, onOpenExample }: { onClose: () => void; onOpenExample: (draft: DslDraft) => void }) {
  const [query, setQuery] = useState('');
  const matches = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase());
  const visible = sections.filter(section => matches([section.title, ...section.lines].join(' ')));
  const examples = DSL_EXAMPLES.filter(example => matches('精选示例模板 ' + example.name + ' ' + example.code));
  return <DslDialog label="EmergenceDSL 使用指南" className="dsl-guide" onClose={onClose}>
    <header className="dsl-heading">
      <h2>[EmergenceDSL 使用指南]</h2>
      <input data-initial-focus type="text" aria-label="搜索 DSL 指南" placeholder="搜索语法 / 函数 / 内置变量"
        value={query} onChange={event => setQuery(event.target.value)} />
      <button type="button" onClick={onClose}>[关闭指南]</button>
    </header>
    <div className="guide-body">
      {visible.map(section => <section className="dsl-panel" key={section.title}>
        <h3>[{section.title}]</h3>
        {section.lines.map(line => <p key={line}>{line}</p>)}
      </section>)}
      {examples.length > 0 && <section className="dsl-panel guide-examples">
        <h3>[精选示例模板]</h3>
        {examples.map(example => <article key={example.name}>
          <div className="dsl-heading"><h4>{example.name}</h4>
            <button type="button" onClick={() => onOpenExample(example)}>[在 DSL IDE 中打开]</button></div>
          <pre>{example.code}</pre>
        </article>)}
      </section>}
      {!visible.length && !examples.length && <p role="status">没有匹配的条目 / 请更换关键词</p>}
    </div>
  </DslDialog>;
}
