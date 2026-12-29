# 涌现分析器 / EMERGENCING

[在线预览 / 猫窝匠实验室](https://sim.xn--mjrp95en9e.vip) | [GitHub 仓库 / Surge-Alloy/Emergencing](https://github.com/Surge-Alloy/Emergencing)

Emergencing 是一款在浏览器中运行的 2D / 3D 粒子涌现分析器，你可以改变单个粒子与邻居的交互规则，观察鸟群如何转向、流体如何扩散，再用实时曲线比较群体行为

- **选择实验**：内置 14 套预设，包含 6 套 JavaScript 规则群和 8 套纯 EmergenceDSL 规则群，最多支持 65536 个粒子
- **控制变量**：将规则应用于全部粒子、指定分组、框选子集或 ID 区间，单独启停每条规则，用滑块实时调参
- **比较结果**：跟踪速度对齐序参量、平均近邻数、平均速率和空间聚集指数，导出规则群以复现实验配置

[快速开始](#快速开始) | [界面操作](#界面操作说明) | [指标解读](#四项实时涌现序参量) | [JS 手册](#javascript-规则编写手册) | [DSL 手册](#emergencedsl-专属向量规则语言手册) | [部署](#cloudflare-部署) | [目录结构](#目录结构)

## 快速开始

### 在线体验

打开[在线预览](https://sim.xn--mjrp95en9e.vip)，推荐使用已开启硬件加速并支持 WebGL 的桌面浏览器

1. 在顶栏的「预设方案」中选择「经典鸟群 Boids 三律」，观察鸟群的运动方向和速度对齐序参量曲线
2. 在规则栈中停用「对齐」，点击 `[重置]`，用相同种子重新运行，比较相同步数下的曲线
3. 重新启用「对齐」，切换到 `[3D]`，拖动视角观察鸟群在深度方向上的分布

### 设备性能守护

启动时若检测到移动设备、窄屏、软件渲染或较低的硬件配置，应用可能会暂停仿真并显示「设备性能提示」，列出可能导致卡顿或发热的原因

- `[我完全信任我的设备!]`：继续运行，浏览器允许会话存储时，当前标签页刷新后不再提示
- `[退出]`：从猫窝匠站内进入且有可返回的历史记录时返回上一页，否则前往猫窝匠项目页

如果运行不流畅，先降低粒子数或切换到 `[2D]`，再逐步增加计算量

### 本地运行

- 开发工具：Node.js 20+ 和 npm
- 运行完整测试时，请使用满足锁定版 `jsdom` 要求的 Node.js 版本：`^22.22.2 || ^24.15.0 || >=26.0.0`

```sh
git clone https://github.com/Surge-Alloy/Emergencing.git
cd Emergencing
npm install
npm run dev
```

打开终端显示的本地地址，工作区会自动保存在浏览器中，本地存储不可用时仍可在当前会话运行

### 测试与构建

在项目根目录运行以下命令，`npm test` 执行测试套件，`npm run build` 先用 TypeScript 检查类型，再由 Vite 将生产文件输出到 `dist/`

```sh
npm test
npm run build
```

## 计算后端与渲染

- 顶栏可选自动 / WebGPU / CPU，实时状态显示实际执行后端，悬停查看原因
- 选择纯 DSL 预设后可逐步增加粒子数，观察实际计算后端和帧率变化，WebGPU 每个计算工作组处理 64 个粒子
- 自动或 WebGPU 模式下，仅启用 DSL 规则且设备支持每阶段 10 个存储缓冲时，主线程使用零回读原生 WebGPU 直绘管线
- 启用 JS 规则、设备不可用或着色器编译失败时，整步切换 CPU，不混用两套粒子状态
- 每条 DSL 规则最多 32 个参数，滑块只更新参数缓冲，不重编译管线
- WebGPU 使用 Counting Sort 与两级并行前缀和构建紧凑空间网格，多工作组并行归约全局量，WGSL 规则采用流式无数组邻居规约
- 原生画布由 requestAnimationFrame 驱动，粒子位置和颜色直接读取 GPU 缓冲，暂停状态仍可保持 60 到 144 FPS 的相机交互
- 指标通过 64 字节双缓冲异步采样，每 8 帧提交一次非阻塞回读，粒子缓冲不会执行逐帧 mapAsync
- WebGPU 单次查询最多返回 64 个邻居，每个粒子每条规则共享 50000 次循环预算，包括网格遍历，超限时丢弃该步 GPU 结果并由 CPU 重算
- GPU 使用单精度浮点数，长期轨迹可能与 CPU 不同，切换 CPU、导出或框选时按需同步完整状态
- 渲染样式与计算后端独立，旧工作区默认自动计算和发光显示
  - 发光：HDR 等离子体着色器用两个三角形绘制一个粒子，顶点着色器让平面始终朝向相机，炽白高斯核心与柔和光晕采用加法混合，交叠的激波与细丝更亮
  - 实体：使用不透明球体并写入深度，前排粒子遮挡后排，康威生命游戏默认使用此样式以保持晶格清晰

## JavaScript 预设示例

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

其余三套 JS 规则群分别为「八邻域均值趋向 + 软核排斥」单组、「非对称粒子生命 Particle Life」四组各 25%，以及「捕食者与猎物群体博弈」G0 猎物群 88% / G1 捕食者 12%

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

### 新建场景与自定义粒子数

- 点击预设旁的 `[+ 新建场景]` 或按 `Ctrl+N` / `Cmd+N`，从第 0 步开始一套独立方案，保留当前维度和粒子数，载入八邻域凝聚运动与彩虹着色两条 DSL 规则
- 新方案出现在「自定义 / 导入方案」分组，浏览器若保留新建窗口快捷键，请改用按钮
- 粒子数量可选快捷档位，或在右侧输入自定义粒子数 `1 ~ 65536`，按回车、移开焦点或点击 `[设定]` 生效，小数四舍五入，越界值取最近边界，清空或按 `Esc` 恢复当前值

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

14 套内置规则群均以真实文件保存在 `src/presets/groups/*.emergencing.json`，由 `src/presets/presets.ts` 使用 `parseRuleGroupFile` 载入校验，与用户导入导出使用完全相同的格式

格式为 `schemaVersion: 1`，包含 `id`、中文展示 `name` / `summary`、`config` 与 `rules`，规则可标记 `kind: 'motion' | 'color'`

导入严格校验注释外的 ASCII 源码、参数键、分组范围、作用范围掩码、布局与步频，错误时显示中文提示，不载入无效数据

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

`config` 允许只写需要覆盖的字段，导出时保存完整当前配置与参数值，`scope` 定义规则作用范围，`paramValues` 的键与注释之外的规则源码均须为 ASCII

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

## JavaScript 规则编写手册

### ASCII 源码与同步执行模型

可执行代码、标识符、字符串、模板字符串及 `param()` 参数键仅使用 7 位 ASCII，避免编辑时切换输入法，注释可使用中文

DSL 用 `param radius = 90 [20 .. 180 : 1] # 邻域搜索半径`，JS 用 `const radius = param('radius', 90, 20, 180, 1); // 邻域搜索半径`，应用后说明自动显示在参数名和热调滑块之间

也可以把说明单独写在声明的紧邻上一行，行尾注释优先，多行调用先读取结束行，再读取起始行，未添加注释时不显示说明栏

每步开始时，引擎用 O(N) 时间构建均匀空间哈希网格，并通过双缓冲隔离当前状态与下一步状态，避免粒子遍历顺序影响结果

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

- `[ASCII ONLY]` 提示非 ASCII 字符所在行，请检查注释外的源码、字符串和参数名
- `[PARAM]` 提示参数键、上下界或步长无效
- `[BUDGET]` 提示循环迭代超过限制，`[运行错误]` 表示执行异常
- `[TIMEOUT]` 表示工作线程超时并触发重启，相关规则会被停用，修改后再启用
- `[DSL 语法错误]` / `[DSL 类型错误]` / `[DSL 名称错误]` 指示 DSL 错误类别和源代码行号
- JavaScript 规则有便捷隔离和循环预算，但不是针对恶意代码的安全边界，仅运行可信规则
- Web Worker 不可用时使用主线程回退，不应运行不可信或无法终止的规则

## EmergenceDSL 专属向量规则语言手册

### 编译器与执行模型

`RuleCompilerPlugin` 通过 `language: 'js' | 'dsl'` 区分编译器，`compile(source)` 返回可执行规则、`RuleParamSpec[]` 与诊断，运行函数统一使用 `p` / `ctx` / `param`

当前 `RuleCompilerRegistry` 同时注册 `JsRuleCompiler` 与 `DslRuleCompiler`，通过 `[JS 规则]` / `[DSL 规则]` 选择语言，切换语言仅自动替换未修改的默认运动与颜色模板，已编辑的代码和草稿保持原文，不自动翻译

DSL 先检查注释外的 7 位 ASCII，再进行词法分析和静态类型检查，向量表达式展开为标量局部变量，不分配临时向量对象，同一次解析生成 `transpiledJs` 和 `transpiledWgsl`，分别用于 CPU 与 WebGPU

支持声明式参数、数值 / 向量 / 布尔运算、条件分支、有限区间循环、邻居遍历、同步粒子记忆和颜色输出，注释以外的代码与参数名仍须使用 ASCII，诊断使用中文并包含 `errorLine`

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

### 编辑体验与八套纯 DSL 规则群

右上角 `[DSL 使用指南]` 可按语法、函数和只读变量搜索，点击示例的 `[在 DSL IDE 中打开]` 把完整代码载入新草稿，不会覆盖原规则

- `[DSL IDE]` 打开网页编辑器，可选择场景中的 DSL 规则或新建运动、颜色草稿，纯 JS 场景从空白目标起步，规则卡的 `[打开 DSL IDE]` 会带入当前未应用的代码
- 输入局部变量名或按 `Ctrl+Space` 触发上下文补全，例如 `let close = within(24)` 后输入 `close.` 查看聚合属性，在 `for item in close` 循环内输入 `item.` 查看邻居字段，向量支持分量和长度补全
- 规则卡和 IDE 实时检查编译结果，IDE 的 `[编译检查]` 会重新执行语法解析、静态类型检查、CPU 沙箱预检和 WGSL 生成，失败时高亮错误行，可点击跳转
- 右侧可核对参数范围与说明，查看 WGSL 或 JS 编译结果，也可筛选符号并点击插入，编译通过不代表设备已启用 WebGPU
- 确认草稿后按 `Ctrl+Enter` 或点击 `[应用到当前场景 / Ctrl+Enter]`，将规则同步到仿真，关闭 IDE 会丢弃未应用的 IDE 修改

在规则卡点击 `[DSL 规则]`，CodeMirror 6 即时切换语法高亮与补全，不重建编辑器，不清空撤销历史或选区

- 注释为灰蓝斜体，关键字为紫色，环境与输出符号为青色，函数为浅绿，数字与参数范围为琥珀色
- 输入 `param` 可补全参数声明，输入 `nb.` 查看邻居聚合，输入 `n.` 查看循环内邻居字段
- `[JS 规则]` 与 `[DSL 规则]` 双向切换时，仅原样默认模板自动换成对应语言的运动或颜色模板，并重置模板参数覆盖值
- 修改过的规则或未应用草稿始终保留，切换语言后应自行检查语法并按 `Ctrl+Enter` 应用
- `[查看编译 JS]` 只编译当前草稿，显示标量化 JavaScript 或带源代码行号的中文错误，不应用规则也不改变运行状态
- `[查看 WGSL]` 在同一只读区域显示当前草稿生成的 WebGPU 计算着色器或中文错误，编辑时同步刷新，再次点击可收起，预览不会应用规则或切换计算后端
- `[接口速查]` 中通过 `[JS 接口]` / `[DSL 语法]` 查阅各自的示例和补全表

以下规则群均只使用原生 DSL，不嵌入 JavaScript

| 规则群 | 配置与观察重点 |
| --- | --- |
| `[DSL] 向量版鸟群 Boids 三律` | 1400 粒子 / 单组 / 环面边界 / 分离、对齐、聚合独立启停 / 质心距离 RGB 染色 |
| `[DSL] 星璇吸积盘与轨道共振` | 1800 粒子 / 弹性边界 / 叉积切向场、中心引力与局部压力 / 3D 向 XY 盘面收缩 / 轨道半径和速率 HSL 染色 |
| `[DSL] Kuramoto 耦合萤火虫同步波` | 1600 粒子 / 环面边界 / 局部正弦相位耦合与同相聚集 / 三次闪光脉冲呈现同步波 |

### 五套数学场实验

每套默认使用 8000 个粒子、单组、自动计算和发光渲染，运动与颜色规则可独立启停，以下参数可直接用滑块调整

| 规则群 | 观察方法 |
| --- | --- |
| `[DSL] 超新星坍缩与激波爆发` | 观察白金核心坍缩后向外扩张的橙红激波，调高 `blast` 对比不同方向的喷流与外围星云细丝 |
| `[DSL] 洛伦兹混沌蝴蝶吸引子` | 沿 Z 轴观察琥珀与青紫双翼，调整 `rho` 观察分岔，2D 用记忆槽保存第三个流变量 |
| `[DSL] 托马斯旋度混沌晶格迷宫` | 沿空间对角线观察三重对称的涡管，调节 `freq` 改变晶格间距，调节 `b` 改变收缩强度 |
| `[DSL] 克拉尼声学驻波共振曼陀罗` | 从 2D 节线切换到 3D 节面，将 `morph_rate` 设为 0 后用 `mode_n` 和 `mode_m` 锁定驻波模态，调高变化率观察花纹重排 |
| `[DSL] 四维霍普夫纤维丛磁暴环流` | 围绕 Y 轴旋转视角，沿彩色纤维观察相扣的环流，调整 `torus_r` 改变环面尺度，切换 2D 观察投影 |

### param 声明与局部变量

参数在顶层声明，格式为 `param key = default [min .. max : step]`，参数键必须是 ASCII 标识符，默认值、上下界与步长必须为有限数字常量

`param` 自动生成实时滑块，参数不可赋值，滑块变动无需重编译，同名参数在不同规则之间互不干扰

范围和步长均可省略，省略范围时上下界至少覆盖 -100 到 100，省略步长时由范围推导，建议显式声明完整规格以便复现实验

`let name = expression` 自动推导 `num` / `vec3` / `bool` 等类型，可在当前作用域重新赋同类型值，花括号创建局部作用域，禁止覆盖内置符号

```dsl
# Declarative sliders and a typed local variable
param radius = 90 [20 .. 200 : 1]
param gain = 1.2 [0 .. 5 : 0.05]
let nb = nearest(8, radius)
if nb.count > 0 {
  steer(nb.mean_pos, gain, 65)
}
```

使用换行或分号分隔语句，`#`、`//` 与 `/* ... */` 为注释，注释支持中文，不能包含禁用分隔符、中文句号或不可打印的控制字符

### vec3 运算符重载与条件控制

`vec(x, y, z = 0)` 构造向量，`pos` / `vel` 等符号已是向量，不需要 JS 的链式方法

| 表达式 | 语义 |
| --- | --- |
| `a + b` / `a - b` | 两向量逐分量加减 |
| `a * b` | 两向量逐分量乘法，不是点积 |
| `v * k` / `k * v` / `v / k` | 标量缩放或除法 |
| `-v` | 向量取反 |
| `v.x` / `v.y` / `v.z` | 读取分量，局部向量分量也可赋值 |
| `v += u` / `v -= u` / `v *= k` / `v /= k` | 更新局部向量，输出目标另有限制 |
| `a < b` / `a <= b` / `a == b` / `a != b` | 标量比较，得到布尔值 |
| `and` / `or` / `not` | 布尔逻辑，支持短路，不隐式把数值转为布尔 |
| `condition ? yes : no` | 同类型数值、向量、布尔或颜色分支 |

`if condition { ... } else { ... }` 支持嵌套，`for i in 0 .. 8 { ... }` 遍历整数半开区间，`break` / `continue` 仅用于循环内部

数值与向量除法遇到零或非有限除数时返回零，每次粒子调用共享 50000 次循环预算，向量在编译时展开为标量局部变量，避免临时向量堆分配

### 粒子与全局只读符号

| 符号 | 类型与含义 |
| --- | --- |
| `pos` / `vel` | 当前位置 / 当前速度 `vec3` 快照 |
| `x` / `y` / `z` / `vx` / `vy` / `vz` | 位置与速度标量分量 |
| `speed` / `mass` / `id` / `group` | 速率 / 质量 / 粒子 ID / 分组编号 0 到 7 |
| `selected` | 是否已选中，布尔值 |
| `center` / `mean_vel` | 全局质心 / 平均速度向量 |
| `group_center(group_id)` | 分组质心，参数为编号而不是位掩码，空组返回全局质心 |
| `bounds` | 边界半尺寸向量，X / Y / Z 对应半宽 / 半高 / 半深 |
| `half_w` / `half_h` / `half_d` | 边界半尺寸标量 |
| `dt` / `time` / `tick` | 固定积分步长 / 累计仿真时间 / 当前步数 |
| `dim` / `count` / `pitch` | 维度 / 粒子总数 / 网格格距 |
| `G0` 到 `G7` / `ALL` | 分组位掩码 1 到 128 / 全部 255，可用 `G0 \| G2` 组合 |

JS 与 DSL 使用同一个同步引擎，两种维度都为 Y 轴向上，2D 会锁定所有 Z 分量为 0，3D 激活完整体积

### accel / force / color / scale / mem[i] 输出

| 写法 | 效果与限制 |
| --- | --- |
| `accel += v` / `accel -= v` / `accel = v` | 累加加速度，等号也是加入本步累加器，不清除其他规则贡献 |
| `force += v` / `force -= v` | 累加力，积分前按质量换算 |
| `vel_delta += v` / `vel_delta -= v` | 累加下一步速度改变量 |
| `accel.y += k` / `force.x -= k` | 单分量累加，向量输出分量仅允许 `+=` / `-=` |
| `color = rgb(r, g, b)` | 0 到 255 的 RGB，自动钳制 |
| `color = color01(r, g, b)` | 0 到 1 的 RGB |
| `color = hsl(h, s, l)` | 色相单位为度，饱和度与亮度为 0 到 1 |
| `scale = k` | 视觉倍率钳制为 0.08 到 3，不改变物理邻域 |
| `mem[i]` / `mem[i] = k` / `mem[i] += k` | 读取或写入 0 到 3 号持久标量槽位，也支持 `-=` / `*=` |

除 `mem[i]` 外的输出只可写入，不可读取，不能把 `accel` 当作普通局部变量使用

同一规则的所有粒子读取同一份记忆快照，写入直到整条运动规则执行结束才统一提交，后续 JS 或 DSL 运动规则及颜色规则可读取提交后的值

`kind: 'color'` 规则在暂停时也执行，仅显示 `color` 与 `scale` 输出，不修改运动和持久记忆，适合独立的闪烁、密度或相位可视化

### nearest / within 与 for n in nb 循环

| 查询或字段 | 含义 |
| --- | --- |
| `nearest(k, radius = 120, mask = ALL)` | 查询半径内最近 k 个邻居，不含自身 |
| `within(radius, max_count = 48, mask = ALL)` | 查询半径内至多 max_count 个邻居，不含自身 |
| `nb.count` | 本次返回邻居数，可能为 0 |
| `nb.mean_pos` / `nb.mean_vel` | 邻居平均位置 / 平均速度向量 |
| `nb.separation` / `nb.separation(comfort)` | 距离平方加权的分离向量，可指定舒适距离 |
| `n.dist` / `n.dir` / `n.offset` | 邻居距离 / 指向邻居单位向量 / 相对位移 |
| `n.pos` / `n.vel` | 邻居位置 / 速度向量 |
| `n.id` / `n.group` / `n.mem[i]` | 邻居 ID / 分组编号 / 只读持久记忆 |

`nb` 与 `n` 为普通局部变量名，查询使用空间哈希并按当前边界规则处理距离，环面位置与方向采用最小镜像，不必手动展开边界

```dsl
# Native vector flocking and memory
param radius = 80 [20 .. 180 : 1]
param gain = 1.2 [0 .. 5 : 0.05]
let nb = nearest(12, radius, ALL)
if nb.count > 0 {
  steer(nb.mean_pos, gain, 65)
  align(norm(nb.mean_vel) * 70, 2, 80)
}
let close = within(22, 24)
for n in close {
  let w = max(0, 1 - n.dist / 22)
  accel -= n.dir * w * 60
}
force += vec(0, -0.5, 0) * mass
mem[0] = mem[0] + dt
let t = clamp(dist(pos, center) / 250, 0, 1)
color = rgb(255 * t, 185 * (1 - t), 255 * (1 - t))
scale = 0.65 + 0.75 * t
```

上例可整体编译运行，实际项目建议把最后三行显示计算放入独立颜色规则，以便暂停调色

### 内置数学与向量函数表

| 函数 | 含义与参数 |
| --- | --- |
| `steer(target, gain = 1, max_accel = 80)` | 趋向目标位置，限制加速度 |
| `align(velocity, gain = 1, max_accel = 80)` | 对齐目标速度，限制加速度 |
| `repel(target, strength = 50, min_dist = 2)` | 距离平方衰减排斥 |
| `damp(rate)` | 添加与速度相反的加速度 |
| `vec(x, y, z = 0)` | 构造三维向量 |
| `len(v)` / `len_sq(v)` / `dist(a, b)` | 长度 / 长度平方 / 向量间距离 |
| `norm(v)` / `limit(v, max_len)` | 安全归一化 / 限制长度，零向量保持零 |
| `dot(a, b)` / `cross(a, b)` | 点积标量 / 三维叉积向量 |
| `lerp(a, b, t)` | 标量或向量线性插值，两端类型必须相同 |
| `clamp(value, min, max)` | 标量范围钳制 |
| `smoothstep(edge0, edge1, value)` | 钳制后的三次平滑插值 |
| `abs(x)` / `sqrt(x)` | 绝对值 / 平方根，非正数平方根为零 |
| `sin(x)` / `cos(x)` / `tan(x)` | 三角函数，角度单位为弧度 |
| `atan2(y, x)` | 双参数反正切，结果为弧度 |
| `min(a, b)` / `max(a, b)` | 两数极值 |
| `floor(x)` / `ceil(x)` / `round(x)` | 向下取整 / 向上取整 / 四舍五入 |
| `pow(x, y)` / `exp(x)` / `hypot(x, y, z)` | 幂 / 自然指数 / 二至三分量长度 |
| `rand()` | 确定性随机数，范围为 [0, 1) |

### 完整相位耦合与独立颜色示例

第一条选择 `[运动规则]`，局部相位平均由 `sin` 耦合计算，`cos` 加权位移使同相粒子温和靠拢

```dsl
# Kuramoto phase coupling and phase-selective clustering
param radius = 78 [20 .. 180 : 1]
param omega = 2.4 [0.2 .. 6 : 0.05]
param coupling = 1.8 [0 .. 6 : 0.05]
let theta = mem[0]
if tick == 0 {
  theta = rand() * 6.28318530718
}
let nb = within(radius, 32)
let phase_sum = 0
let drift = vec(0, 0, 0)
for n in nb {
  let delta = n.mem[0] - theta
  phase_sum += sin(delta)
  drift += n.offset * max(0, cos(delta))
}
mem[0] = (theta + omega * dt + coupling * phase_sum / max(1, nb.count) * dt) % 6.28318530718
accel += limit(drift / max(1, nb.count) * 0.16, 12)
```

第二条选择 `[颜色规则]` 并启用 `[规则着色]`，读取运动规则提交后的相位，不改变相位本身

```dsl
# Synchronized flash pulses from committed memory
let pulse = pow(0.5 + 0.5 * sin(mem[0]), 3)
color = hsl(75 + 70 * pulse, 0.65 + 0.3 * pulse, 0.08 + 0.68 * pulse)
scale = 0.65 + 0.85 * pulse
```

遇到编译错误时用 `[查看编译 JS]` 或 `[查看 WGSL]` 检查当前草稿，依据中文错误类别与行号修正，预览成功不代表草稿已经应用

## Cloudflare 部署

仅在需要发布站点时运行部署命令，本地开发和测试无需 Cloudflare 账号

发布前请确认终端可调用支持 `cf deploy --prebuilt` 的 `cf` 命令，并已登录有权管理目标 Worker 和域名的 Cloudflare 账号

> 当前脚本的目标是 Worker `emergencing-sim` 和域名 `sim.xn--mjrp95en9e.vip`，部署自己的副本前，请先在 `scripts/deploy-cf.mjs` 中将 `name` 和 `domains` 改为自己的配置

```sh
npm run deploy
```

该命令先执行 `npm run build`，构建成功后由 `scripts/deploy-cf.mjs` 将 `dist/` 复制到 `.cloudflare/output/v1/workers/default/assets/`，生成单页应用配置并调用 `cf deploy --prebuilt` 发布

## 目录结构

界面使用 React、Three.js 和 CodeMirror 6，仿真默认在 Web Worker 中运行，通过快照向界面传递粒子状态和指标

```text
scripts/
  deploy-cf.mjs               Cloudflare 预构建资源打包与发布
src/
  main.tsx                    应用入口
  App.tsx                     工作区与仿真控制
  workspace.ts                工作区校验与持久化
  format.ts                   数值格式化
  styles.css                  界面样式
  components/
    TopBar.tsx                仿真控制与预设选择
    ViewportCanvas.tsx        粒子渲染与视角交互
    GroupPanel.tsx            粒子分组、颜色与占比
    RuleWorkbench.tsx         规则栈、作用范围与实时参数
    CodeEditor.tsx            规则编辑、语法高亮与补全
    MetricsPanel.tsx          实时指标与历史曲线
    DevicePerformanceGuard.tsx  设备检测与性能提示
    ErrorBoundary.tsx         运行异常提示与组件重试
  presets/
    presets.ts                内置预设注册
    ruleGroupFile.ts          规则群文件解析与校验
    groups/
      *.emergencing.json      可独立导入的规则群
  rules/
    types.ts                  规则编译接口
    registry.ts               编译器注册表
    jsCompiler.ts             JavaScript 规则编译
    dslCompiler.ts            EmergenceDSL 解析与类型检查
    wgslCodegen.ts            DSL 到 WGSL 的代码生成
    wgslRuntime.ts            WGSL 规则运行时与共享声明
  engine/
    types.ts                  仿真数据类型
    groups.ts                 分组与粒子数量分配
    particleStore.ts          粒子状态存储
    spatialGrid.ts            空间哈希与邻居查询
    world.ts                  同步规则执行与积分
    metrics.ts                涌现指标统计
    vecPool.ts                临时向量池
    webgpuEngine.ts           WebGPU 资源管理与计算调度
    webgpuRenderer.ts         原生 WebGPU 画布直绘与相机缓冲
    webgpuKernels.ts          网格构建、全局统计与积分着色器
  worker/
    protocol.ts               线程消息协议
    sim.worker.ts             后台仿真
    simClient.ts              通信、超时恢复与主线程回退
tests/                        引擎、规则、界面与文案合规测试
index.html                    页面入口
```
