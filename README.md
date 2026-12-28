# 涌现分析器 / EMERGENCING

## 项目简介与核心亮点

Emergencing 是运行在浏览器中的 2D / 3D 粒子涌现分析器，用局部规则观察群体结构、迁徙与空间聚集

- 基于 Vite / React / TypeScript / Three.js / CodeMirror 6 / Web Worker
- 支持数千粒子、多个同步规则、四种作用范围、1 到 8 个动态分组与规则栈顺序执行
- 统一 Y 轴向上，2D 严格锁定 Z = 0，切换 3D 时以确定性微扰展开深度
- 均匀空间哈希网格构建复杂度为 O(N)，双缓冲快照避免粒子遍历顺序偏差
- 规则编辑、接口补全、Ctrl+Enter 应用、实时参数滑块无需重编译
- 内置经典鸟群三律、双遍 SPH 流体、康威生命游戏、八邻域聚合、粒子生命、捕食者与猎物六套规则群
- 中文界面与中文说明，规则源码、注释、模板、API 标识符和参数键始终保持 7 位 ASCII
- 本地自动保存配置与规则，存储不可用时仍可在当前会话运行

## 快速开始

### 环境要求

- Node.js 20+ 与 npm
- 支持 ES 模块和 WebGL 的浏览器，建议启用硬件加速
- 安装或测试依赖如提示更高版本要求，请以锁定依赖的环境声明为准

在项目根目录依次运行

```sh
npm install
npm run dev
```

打开终端显示的本地地址，使用以下命令执行测试与生产构建

```sh
npm test
npm run build
```

生产文件输出到 `dist/`，开发环境在页面与工作线程之间传输快照

## 三套旗舰规则群

### 经典鸟群 Boids 三律

默认首套规则群为 1400 只飞鸟，只有一个占比 100% 的 G0 飞鸟群，周期边界与随机布局适用于 2D / 3D

- 分离、对齐、聚合三条运动规则独立启停，便于对照每条局部法则的效果
- 分离平滑规避近距碰撞，对齐朝邻居平均航向巡航，聚合靠拢局部邻居中心
- 第四条颜色规则用 `p.pos.sub(ctx.center).len()` 按距大部队中心的长度染色，核心暖金、中部青色、外围紫色

### 液体 SPH (IOCCC 2012)

完整名称为「液体 SPH (致敬 IOCCC 2012 流体力学)」，以 1600 个单组粒子、左侧水柱与弹性边界演示溃坝浪涌

- 第一遍以二次核与三次核计算局部密度和近场密度，写入记忆槽 0 / 1
- 整条密度规则执行完毕后同步提交，第二遍通过 `p.getMem` 与 `nb.mem` 读取同一步的密度并累计压力、粘滞力与向下重力
- 低于静止密度时压力项吸引，高于静止密度时排斥，近场项进一步限制拥挤
- 独立颜色规则结合密度与速率呈现深水蓝、青绿与快速浪花白沫
- 这是便于规则实验的粒子流体模型，不用于工程级流体求解

### 康威生命游戏 2D/3D

4096 个细胞静止排列，边界半尺寸均为 256，最大速率与初速均为 0，默认以 12 Hz 更新状态

- 2D 为 64 x 64 周期晶格，格距 8，精确 8 邻域使用 B3/S23，即死细胞恰有 3 个活邻居时出生，活细胞有 2 或 3 个活邻居时存活
- 3D 为 16 x 16 x 16 周期晶格，格距 32，自动使用精确 26 邻域 B5/S45，即恰有 5 个活邻居时出生，有 4 或 5 个活邻居时存活
- 两种维度均用 `ctx.gridPitch * 1.8` 查询相邻晶格层，不包含第二层轴向细胞
- 状态更新在单条规则内同步完成，颜色规则读取提交后的状态，以翠绿、青色、金色显示龄期，死细胞暗化并缩小
- 切换维度会按目标晶格重建，细胞不会随积分移动

其余三套规则群分别为「八邻域均值趋向 + 软核排斥」单组、「非对称粒子生命 Particle Life」四组各 25%，以及「捕食者与猎物群体博弈」G0 猎物群 88% / G1 捕食者 12%

## 界面操作说明

### 场域、坐标与视角

- `[2D]` 使用正交视图，左键拖拽平移，滚轮缩放
- `[3D]` 使用轨道视图，左键旋转，右键平移，滚轮缩放
- 两种模式均为 +X 向右 / +Y 向上，重力应施加在 -Y 方向
- 2D 的位置、速度和加速度 Z 分量均为 0
- 随机或水柱布局从平面切换 3D 时，粒子沿深度范围的 35% 进行确定性展开，网格布局则按目标维度重建
- `[重置视角]` 恢复相机，不重置规则和仿真

### 仿真、边界与着色

- `[暂停]` / `[运行]` 控制连续演化，`[单步]` 推进一次仿真
- `[重置]` 根据当前配置与种子重新初始化粒子
- `[环面穿越]` 使粒子从相对边界返回，近邻查询使用最小镜像距离
- `[弹性边界]` 使粒子在边界反弹
- `[按分组]` / `[按速率]` / `[按密度]` / `[规则着色]` 切换粒子颜色
- 选择预设会载入对应规则与物理配置，`[恢复默认]` 返回首套默认方案并运行
- `[换种重排]` 递增种子并重新生成粒子分布

### 子集与规则栈

按住 `Shift + 左键拖拽` 在视口框选粒子，也可使用 `[随机抽选 15%]` 与 `[清空选择]`

| 作用范围 | 行为 |
| --- | --- |
| `[全部粒子]` | 对全部粒子执行规则 |
| `[指定分组]` | 仅匹配当前启用的 G0 到 G7 分组 |
| `[框选子集]` | 仅匹配当前已选粒子 |
| `[ID 区间]` | 匹配起始 ID 与结束 ID 之间的粒子，包含两端 |

规则栈支持新增、中文命名、启停、删除与独立语言切换，修改源码后点击 `[应用规则 / Ctrl+Enter]` 才会生效

`[接口速查]` 展示 ASCII 示例与中文 API 说明，实时参数滑块直接更新当前数值，不重新编译规则，`[默认]` 恢复声明中的默认值

本地工作区键为 `emergencing.workspace.v3`，同时保存自定义规则群列表，v1 与 v2 缓存不再自动载入，旧缓存不会被删除

### [粒子分组与占比] 独立面板与初始布局

- 独立的 `[粒子分组与占比]` 面板支持 1..8 组、改色与均分占比，不依赖规则卡的作用范围控件
- 引擎默认只有 `G0 主群`，首套鸟群方案命名为 `G0 飞鸟群`，均占比 100%
- 占比按权重归一化，全部为 0 时按等权处理，最大余数法分配精确整数数量
- 分组占比或组数变化会原位重分组，不重置位置、速度、记忆、步数或选择
- 三种初始布局为 `[随机分布]`、`[整齐网格]`、`[左侧水柱]`，切换布局会重置世界
- 正方形边界下的平方数粒子构成精确周期方格，立方体边界下的立方数粒子构成精确周期体格
- 网格初速为 0，记忆槽 0 按种子初始化为约 28% 的二维活细胞或 18% 的三维活细胞
- `ctx.gridPitch` 给出实际格距，二维 Moore 邻域半径可取 `ctx.gridPitch * 1.42`，三维可取 `ctx.gridPitch * 1.74`
- 水柱布局在左侧生成带微扰的紧密子网格，初速为 0，适合重力与多阶段流体规则
- `[演化步频]` 滑块控制 1 到 60 Hz，规则群文件支持 1 到 120 Hz，与积分步长 `dt` 相互独立

### .emergencing.json 规则群文件

`[导出规则群]` 下载当前配置与完整规则栈，文件名为 `<presetId>.emergencing.json`

`[导入规则群]` 校验文件后加入自定义预设并立即载入，重复 ID 自动改名，不覆盖原有预设

六套内置规则群均以真实文件保存在 `src/presets/groups/*.emergencing.json`，由 `src/presets/presets.ts` 使用 `parseRuleGroupFile` 载入校验，与用户导入导出使用完全相同的格式

格式为 `schemaVersion: 1`，包含 `id`、中文展示 `name` / `summary`、`config` 与 `rules`，规则可标记 `kind: 'motion' | 'color'`

导入严格校验 ASCII 源码、参数键、分组范围、作用范围掩码、布局与步频，错误时显示中文提示，不载入无效数据

最小可导入示例，保存为 `custom-center.emergencing.json` 后选择 `[导入规则群]`

```json
{
  "schemaVersion": 1,
  "id": "custom-center",
  "name": "中心双色实验",
  "summary": "按全局中心区分左右颜色",
  "config": {
    "count": 600,
    "colorMode": "rule",
    "groups": [{ "name": "G0 主群", "color": "#38bdf8", "ratio": 100 }]
  },
  "rules": [{
    "id": "center-color",
    "name": "中心双色 [全部]",
    "kind": "color",
    "enabled": true,
    "language": "js",
    "scope": { "mode": "all", "groupsMask": 255, "rangeStart": 0, "rangeEnd": 0 },
    "code": "p.setRgb(p.x < ctx.center.x ? 40 : 240, 180, 220);",
    "paramValues": {}
  }]
}
```

`config` 允许只写需要覆盖的字段，导出时保存完整当前配置与参数值，`scope` 定义规则作用范围，`paramValues` 的键与规则源码均须为 ASCII


## JavaScript 规则编写手册

### 纯英文规则与同步执行模型

规则正文、代码注释、字符串、模板及 `param()` 参数键仅使用 7 位 ASCII，避免编辑时切换输入法，中文只用于界面名称和代码外的说明

每条启用规则对匹配的粒子调用一次，输入 `p` / `ctx` 始终读取本步快照，运动规则的力、加速度与速度增量写入累加区，全部运动规则完成后统一积分并计算指标

每条运动规则内部同步读取旧记忆、写入下一记忆，整条规则执行完毕立即提交，后续规则可通过 `p.getMem()` 与 `nb.mem()` 读取同一步前一阶段的结果，适合先密度后压力的多阶段 SPH

颜色规则在构建快照时执行，暂停时编辑与调参仍立即刷新，颜色规则不改变运动或持久记忆，运动规则中的显示输出作为底层并由颜色规则按顺序覆盖

积分采用半隐式欧拉，随后应用全局阻尼、最大速率限制与边界处理，不要直接赋值 `p.x` 或 `p.vx`，应通过累加方法修改运动

规则执行前重置临时向量池，临时向量与邻居视图只在本次粒子调用内有效，持久状态请使用 `getMem()` / `setMem()`

### p 粒子游标

| API | 含义 |
| --- | --- |
| `p.id` / `p.group` / `p.selected` | 粒子 ID / 分组编号 0 到 7 / 是否被选中 |
| `p.x` / `p.y` / `p.z` | 只读位置快照 |
| `p.vx` / `p.vy` / `p.vz` | 只读速度快照 |
| `p.pos` / `p.vel` / `p.speed` / `p.mass` | 临时位置向量 / 临时速度向量 / 速率 / 质量 |
| `p.addForce(fx, fy, fz = 0)` | 按质量换算后累加加速度 |
| `p.addForceVec(vec, scale = 1)` | 以向量形式施加力 |
| `p.addAccel(ax, ay, az = 0)` | 直接累加加速度 |
| `p.addAccelVec(vec, scale = 1)` | 以向量形式累加加速度 |
| `p.addVel(vx, vy, vz = 0)` | 累加下一步速度改变量 |
| `p.steerToward(target, gain = 1, maxAccel = 80)` | 趋向目标坐标，限制加速度幅值 |
| `p.steerVelocity(velocity, gain = 1, maxAccel = 80)` | 趋向目标速度，限制加速度幅值 |
| `p.repelFrom(target, strength = 50, minDist = 2)` | 远离目标，使用距离平方衰减排斥 |
| `p.damp(rate)` | 添加与当前速度相反的加速度 |
| `p.getMem(slot)` | 读取 0 到 3 号持久槽位 |
| `p.setMem(slot, value)` | 写入下一记忆，本规则内读取仍为旧值，下一条运动规则读取已提交值 |
| `p.setColor(r, g, b)` | 设置 0 到 1 的 RGB，最大分量大于 1.5 时自动按 255 归一化 |
| `p.setRgb(r, g, b)` | 设置 0 到 255 的 RGB 并钳制范围 |
| `p.setHsl(h, s, l)` | 色相按 360 度循环，饱和度与亮度范围为 0 到 1 |
| `p.setScale(scale)` | 设置视觉半径倍率，钳制为 0.08 到 3，不改变物理近邻 |

### ctx 空间查询与环境

| API | 含义 |
| --- | --- |
| `ctx.dt` / `ctx.time` / `ctx.tick` | 固定时间步长 / 累计仿真时间 / 当前步数 |
| `ctx.dim` / `ctx.count` | 当前维度 2 或 3 / 粒子数量 |
| `ctx.bounds.halfW` / `halfH` / `halfD` | X / Y / Z 轴边界半尺寸 |
| `ctx.nearest(k, maxRadius = 120, mask = 255)` | 查询半径内最近 k 个邻居，不包含自身 |
| `ctx.within(radius, maxCount = 48, mask = 255)` | 查询半径内邻居，最多返回 maxCount 个 |
| `ctx.vec(x = 0, y = 0, z = 0)` | 分配本次调用内有效的临时向量 |
| `ctx.rand()` | 返回确定性随机数，范围为 [0, 1) |
| `ctx.G0` 到 `ctx.G7` / `ctx.ALL` | 分组位掩码 1 到 128 / 全部 255 |
| `ctx.center` / `ctx.meanVel` | 本次规则阶段预计算的全局质心 / 平均速度 |
| `ctx.groupCenter(groupId)` | 分组质心，空组返回全局质心 |
| `ctx.gridPitch` | 网格布局的实际格距，否则为空间哈希尺寸 |

用按位或组合查询掩码，如 `ctx.G0 | ctx.G2`，掩码决定查询对象，不改变当前规则的作用范围

### nb 邻居聚合视图

`nb` 是示例中的局部变量名，可由 `ctx.nearest()` 或 `ctx.within()` 获得

| API | 含义 |
| --- | --- |
| `nb.count` | 当前返回的邻居数量，可能小于请求值 |
| `nb.meanPos()` | 邻居位置均值，环面模式采用相对自身的最小镜像位置 |
| `nb.meanVel()` | 邻居速度均值 |
| `nb.separationVec(comfortDist)` | 累加近距排斥向量，只考虑指定舒适距离内的邻居 |
| `nb.dist(i)` / `nb.dirTo(i)` | 第 i 个邻居的距离 / 指向邻居的单位向量 |
| `nb.id(i)` / `nb.group(i)` | 第 i 个邻居的粒子 ID / 分组编号 |
| `nb.x(i)` / `nb.y(i)` / `nb.z(i)` | 邻居位置，环面模式采用最小镜像坐标 |
| `nb.vx(i)` / `nb.vy(i)` / `nb.vz(i)` | 邻居速度 |
| `nb.mem(i, slot = 0)` | 邻居当前阶段已提交的持久记忆 |

索引从 0 开始，必须小于 `nb.count`，省略 `separationVec()` 的距离参数时会考虑本次查询返回的全部邻居

### param 实时滑块声明

```js
const gain = param('gain', 1.2, 0, 5, 0.05);
```

参数顺序为键名、默认值、下界、上界、步长，省略时下界为 -100、上界为 100、步长为 0.1

键名必须匹配 `[a-zA-Z_][a-zA-Z0-9_]*`，同一规则的同名参数共享数值，不同规则互相独立，建议使用字面量声明，以便编译器稳定提取滑块

### 示例一 / 周围 8 粒子位置平均趋向

设置作用范围为 `[全部粒子]`，粘贴以下完整规则并应用

```js
const radius = param('radius', 100, 20, 200, 1);
const gain = param('gain', 1.2, 0, 5, 0.05);
const comfort = param('comfort', 16, 4, 40, 1);
const core = param('core', 180, 0, 600, 5);
const nb = ctx.nearest(8, radius, ctx.ALL);
if (nb.count > 0) {
  p.steerToward(nb.meanPos(), gain, 65);
  p.addAccelVec(nb.separationVec(comfort), core);
}
p.damp(0.12);
```

### 示例二 / 重力 + 局部子集浮力

建议选择 `[弹性边界]`，创建两条规则，共同读取快照并累加作用

第一条设置为 `[全部粒子]`，提供向下重力与局部流体压力

```js
const gravity = param('gravity', -120, -300, 30, 1);
const radius = param('pressure_radius', 25, 8, 60, 1);
const pressure = param('pressure', 260, 0, 900, 5);
p.addAccel(0, gravity, 0);
const nb = ctx.within(radius, 48, ctx.ALL);
p.addAccelVec(nb.separationVec(), pressure);
p.damp(0.08);
```

第二条设置为 `[指定分组]` 且只启用 `[G0]`，仅给中心附近的 G0 粒子增加局部浮力

```js
const width = param('plume_width', 105, 20, 220, 1);
const lift = param('buoyancy', 310, 0, 650, 5);
const radial = Math.hypot(p.x, ctx.dim === 3 ? p.z : 0);
if (radial < width) {
  const heat = 1 - radial / width;
  p.addAccel(-p.x * 0.25, lift * (0.4 + heat * 0.6), -p.z * 0.25);
} else if (p.y < -ctx.bounds.halfH * 0.65) {
  p.addAccel(-p.x * 0.7, 45, -p.z * 0.7);
}
```

### [颜色规则] / 暂停时可调的显示输出

点击 `[+ 新增颜色规则]` 自动切换 `[规则着色]`，规则只控制颜色与半径

使用 `p.setColor` 设置归一化 RGB、`p.setRgb` 设置 0 到 255 的 RGB、`p.setHsl` 设置色相与亮度、`p.setScale` 设置视觉半径，结合 `ctx.center` 可按全局中心距离染色，结合 `nb.mem(i, slot)` 可读取邻居已提交的密度或细胞状态

```js
const radius = param('radius', 250, 1, 800, 1);
const t = Math.min(1, p.pos.sub(ctx.center).len() / radius);
p.setRgb(255 * t, 180 * (1 - t), 255 * (1 - t));
p.setScale(0.6 + t);
```

### 诊断与执行限制

- `[ASCII ONLY]` 提示非 ASCII 字符所在行，请检查源码、注释、字符串和参数名
- `[PARAM]` 提示参数键、上下界或步长无效
- `[BUDGET]` 提示循环迭代超过限制，`[运行错误]` 表示执行异常
- `[TIMEOUT]` 表示工作线程超时并触发重启，相关规则会被停用，修改后再启用
- `[DSL 语法错误]` / `[DSL 类型错误]` / `[DSL 名称错误]` 指示 DSL 错误类别和源代码行号
- JavaScript 规则有便捷隔离和循环预算，但不是针对恶意代码的安全边界，仅运行可信规则
- Web Worker 不可用时使用主线程回退，不应运行不可信或无法终止的规则

## 四项实时涌现序参量

每项显示最近 240 个不同仿真步的采样，暂停时不会重复采样，步数回退会清空历史

| 指标 | 计算与解读 |
| --- | --- |
| 速度对齐序参量 `polarization` | 速度单位向量和的模除以粒子数，范围 0 到 1，越接近 1 表示运动方向越一致，静止粒子不贡献方向但计入总数 |
| 平均近邻数 `avgNeighbors` | 探测半径内返回的邻居数量均值，不包含自身，统计全部邻居，不再截断为 64 个 |
| 平均速率 `meanSpeed` | 所有粒子速率模长的均值，反映整体运动强度 |
| 空间聚集指数 `clusterIndex` | 网格占据数方差除以均值，包含空网格，约 1 对应近似泊松分布，较大值表示更强聚集，并非独立团簇数量 |

密度着色使用连续线性核加权和，平均近邻数仍使用精确整数计数

速率与密度着色使用 128 桶直方图，将经验分位数与 5% 到 95% 线性量程混合，实现动态分位数色阶，顶部显示动态量程，极小与极大量程保持相对分布，只有数值完全相同的常量场映射到色带中点，选中粒子保持高亮

当前近邻指标使用固定探测半径 60，空间聚集指数受网格尺寸影响，比较实验时应保持配置一致

## 目录结构

```text
src/
  App.tsx
  main.tsx
  workspace.ts
  components/
  presets/
    presets.ts
    ruleGroupFile.ts
    groups/
      *.emergencing.json
  rules/
    types.ts
    registry.ts
    jsCompiler.ts
  engine/
    particleStore.ts
    spatialGrid.ts
    world.ts
    metrics.ts
    vecPool.ts
  worker/
    protocol.ts
    sim.worker.ts
    simClient.ts
tests/
index.html
README.md
```

- `components/` 提供顶部控制栏、场域、规则工作台、代码编辑器与指标面板
- `presets/groups/` 保存六套可独立导入的规则群 JSON，中文展示信息与纯 ASCII 规则正文共用导入导出协议
- `workspace.ts` 校验并持久化工作区，中文名称和 ASCII 规则分别验证
- `rules/` 提供语言无关编译协议、注册表、JavaScript 编译与运行时 API
- `engine/` 实现粒子存储、空间索引、同步双缓冲积分和指标统计
- `worker/` 负责消息协议、后台演化、超时恢复与主线程回退
- `tests/` 覆盖规则编译、坐标契约、空间查询、工作线程恢复、界面行为与中文排版合规

## 第二阶段 / EmergenceDSL 编译器

`RuleCompilerPlugin` 通过 `language: 'js' | 'dsl'` 区分编译器，`compile(source)` 返回可执行规则、`RuleParamSpec[]` 与诊断，运行函数统一使用 `p` / `ctx` / `param`

当前 `RuleCompilerRegistry` 同时注册 `JsRuleCompiler` 与 `DslRuleCompiler`，通过 `[JS 规则]` / `[DSL 规则]` 选择语言，切换语言不会自动翻译现有代码

DSL 先检查 7-bit ASCII，再进行词法分析和静态类型检查，向量表达式展开为标量局部变量，不分配临时向量对象，编译结果的 `transpiledJs` 可用于检查生成的 JavaScript

支持声明式参数、数值 / 向量 / 布尔运算、条件分支、有限区间循环、邻居遍历、同步粒子记忆和颜色输出，所有规则代码与参数名仍须使用 ASCII，诊断使用中文并包含 `errorLine`

```dsl
# Tunable attraction with synchronous neighbor reads
param radius = 90 [20 .. 200]
param gain = 1.2 [0 .. 5 : 0.05]
let nb = within(radius, 48, ALL)
if nb.count > 0 {
  accel += (nb.mean_pos - pos) * gain
  accel += nb.separation(20) * 10
}
```

`mem[slot]` 读取当前规则通道的只读快照，写入在整条规则执行完毕后统一提交，下一条 JS 或 DSL 规则可读取新值，`kind: 'color'` 规则在暂停时也可输出 `color` 与 `scale`，但不能修改物理状态

标量与向量除法在除数为零或非有限数时返回零，每次粒子调用共享 50000 次循环预算，编译时使用 2D / 3D 和单粒子 / 双粒子探测，运行时仍保留预算保护

插件继续通过 `RuleCompilerPlugin` 与注册表的 `register()` 扩展，可复用仿真引擎、作用范围、参数热调、界面状态与工作线程协议，无需改写积分逻辑

新增语言同样应保持 ASCII 源码约束，输出兼容的可执行函数与参数规格，并补充编译、错误定位、同步行为和 UI 测试
