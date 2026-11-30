# DSH 地图系统（dsh-map）2D 完整设计与实施规划

> **版本**：v2.1-全量2D  
> **日期**：2026-11-06  
> **面向读者**：第一次接触本工程的新人、后续接手的工程师、评审者  
> **范围**：所有含地图的 2D 游戏（俯视、等距、横版、沙盒、网格第一人称、点击式、车道/赛道）；**不涉及 3D、深度、体素、3D navmesh、3D 场景图**  
> **状态**：设计规划（Plan），尚未开始编码  
> **依据**：opencode-mem 本地记忆、supermemory 云端会话捕获、DSH 本机包文档、本次联网检索的论文与开源项目  
> **一句话**：把地图做成 AI 的“外部数据库 + 本地导航员 + 可自学习的试验场”，让模型只问“去哪、为什么、怎么交互”，不心算坐标、不读全图、不重复描述路线。  
> **决策基线**：全量 2D、不砍功能、不区分 v1/v2；人工导入优先、AI 自动生成/学习；混合存储 + 多坐标；精度优先、token 只做附加指标；CBS/ORCA 进核心；DSH 可视化设置页覆盖全部配置。

**配套文档**：

- 存储/坐标详细对比（6 种存储 × 8 种坐标）：`C:\Users\15689\.opencode\plan\dsh-map-storage-coordinate-options.md`
- 本文件：主设计/施工/测试规划

---

## 目录

- [0. 先读这一页：既往信息、概念、作用、环境准备](#0-先读这一页既往信息概念作用环境准备)
- [1. 2D 地图系统的具体结构](#1-2d-地图系统的具体结构)
- [2. 各模块的逻辑关系](#2-各模块的逻辑关系)
- [3. 四大数据模块的详细制作过程与工具](#3-四大数据模块的详细制作过程与工具)
- [4. 导航系统：A*、JPS、HPA*、D* Lite 与经验寻路](#4-导航系统ajpshpad-lite-与经验寻路)
- [5. 存储与缓存优化](#5-存储与缓存优化)
- [6. 效率与性能优化](#6-效率与性能优化)
- [7. Token 经济优化：让 AI 少花 token 玩游戏](#7-token-经济优化让-ai-少花-token-玩游戏)
- [8. 提示词工程标准（逐模块）](#8-提示词工程标准逐模块)
- [9. 参考论文、开源工具与网络资料](#9-参考论文开源工具与网络资料)
- [10. 实施路线图、测试门禁与风险](#10-实施路线图测试门禁与风险)
- [附录](#附录)

### 新人阅读路线（不想读 5000 行？按这个顺序）

1. **先读** §0.0（既往信息）→ §0.1（概念）→ §0.4（环境）。
2. **再看** §1.1（七层图）→ §1.10（模块关系图）→ §2.1（依赖图）。
3. **动手前**读 §3.1（BASE）→ §3.3（DYN）→ §4.3（A*）→ §4.9（经验寻路）。
4. **省钱**读 §7.3（Map Card）→ §7.6（text/meta）→ §7.7（前缀缓存）。
5. **写提示词**读 §8.2（P0）→ §8.3（P1）→ §8.5（逐模块）。
6. **验收**读 §10.2（G0–G8）→ 附录 D（测试夹具）。

> 其余章节是“用到再查”的参考；不要从第一页硬读到最后一页。

---

# 0. 先读这一页：既往信息、概念、作用、环境准备

## 0.0 我们之前到底定过什么（先给结论）

### 0.0.1 一句话结论

> **地图系统在 2026-11-01 已经完成了“概念设计”，但没有进入实现；dsh-screen-eyes v0.3.0 明确把地图排除在外。现在要做的，是把那份设计收敛成可施工的 2D 版本。**

### 0.0.2 既往信息全景（来自 opencode-mem 本地库）

以下 6 条是当前工程最相关的记忆。它们是“原始设计约束”，后续实现不得随意违背；如果要改，必须写明理由并更新本文件。

| 记忆 ID | 主题 | 关键内容（原文要点） |
|---|---|---|
| `mem_1793557836872_n4w78x300` | 总览与分层架构 | 三层：感知层（运动传感器）→ 世界模型层（地图工具）→ 决策层（反射 20–50Hz / 战术 2–10Hz / 战略 0.1–1Hz）。地图是外部数据库，不是上下文；LLM 只选目标，A*/HPA*/Dijkstra/TSP 由工具算。所有数据带 `as_of`、`conf`、`ttl`、`source`。 |
| `mem_1793557838036_ujvu5ka70` | 地图工具（BASE/VAR/DYN/LOG） | 四层：BASE 基准图、VAR 状态变体、DYN 临时缓存、LOG 事件日志。核心 JSON schema 含 `coord`、`layers`、`entities`、`rules`、`derived`、`meta`、`ext`。Map Card 固定 section 顺序：SPAWN → SLOT → RESOURCE → ROUTE → CHOKE → POI → EVENT → RULE → NOTE。寻路：单图 A*（大图 JPS）、大世界 HPA*、跨图传送图 Dijkstra + 每图 A*、多目标 TSP/VRP、动态障碍 D* Lite。 |
| `mem_1793557838622_ciz8l1gp4` | 缓存地图与过滤器 | 缓存地图不是第二张完整地图，而是 BASE 上的“稀疏增量 + 事件日志”。条目字段：`id/map_id/kind/pos/state/owner/observed_at/last_seen/conf/ttl/scope/source`。TTL：弹道 0.2s、单位 2–5s、建筑 30s、临时障碍 20s–2min、地形 ∞。四道写入闸：传感器、语义、持久性、决策相关性。`keep = salience × persistence × novelty × confidence × relevance / cost`。闲逛 NPC 只记“活动包络”（anchor/zone/schedule/role/blocking），不记逐帧位置。 |
| `mem_1793557839128_0mrt6uvku` | 决策分层、动作接地、跨地图任务 | 反射层 20–50Hz、战术层 2–10Hz、战略层 0.1–1Hz；DeepSeek 绝不进实时微操。LLM 输出高层 DSL（BUILD/UPGRADE/SELL/TRAIN/ATTACK_MOVE/CAPTURE/USE），执行层校验后转键鼠。跨图路径 = 传送图最短路 + 每图 A*；任务分解用 HTN/PDDL-lite；多目标收集用 TSP/VRP。所有对象共享 `id/map_id/t/conf/source/ttl`。 |
| `mem_1793557839623_ibhqz2dqy` | 游戏适配、路线与风险 | 塔防最可行（固定地图、少量实体、慢节奏）；RPG Maker 可行（网格 + A* + OCR）；RTS 只做宏观；FPS 不做。MVP 路线 P0 统一事件 schema + DYN TTL + Map Card；P1 单图 A* + 跨图传送图 + HPA*；P2 BASE/VAR/DYN 提升与失效；P3 概率化/冲突；P4 评估基准；P5 多游戏适配器。风险：感知瓶颈、迷雾、ID 跳变、坐标漂移、知识过期、上下文膨胀、成本延迟、合规。 |
| `mem_1793557837353_dohoctguo` | 运动传感器 | 四层管线：变化检测、目标跟踪、像素运动、形状分割；输出 `tracks[]`、`events[]`、`global`。它是“测量仪 + 触发器”，不是决策器。与地图的关系：它是 DYN 的观测来源之一，不直接改 BASE。 |

**补充**：`mem_1793557840175_dvv1n3gvl` 记录了本机硬件（RTX 4060 Laptop 8GB + 32GB RAM）与本地视觉模型档位，决定了“内嵌模型自动提取”只能走轻量模型 + 本地 OCR + 可选 4B VLM 的路线。

### 0.0.3 既往模块关系图（原始设计）

```text
┌──────────────────────────────────────────────────────────────┐
│ 决策层                                                       │
│  战略 0.1–1Hz：DeepSeek（目标/资源/攻防方向）                │
│  战术 2–10Hz：规则/行为树/搜索（编队、走位、建造队列）       │
│  反射 20–50Hz：运动检测、跟踪、躲避、集火、施法（本地）      │
└───────────────────────────┬──────────────────────────────────┘
                            │ 只读查询 / 高层 DSL
┌───────────────────────────▼──────────────────────────────────┐
│ 世界模型层：地图工具                                          │
│  BASE 基准图 + VAR 状态变体 + DYN 临时缓存 + LOG 事件日志     │
│  查询：route / nearest / los / cover / zone / reachable       │
│  寻路：A* / JPS / HPA* / Dijkstra / D* Lite / TSP             │
│  表达：Map Card（行式、稳定 ID、只给结论）                    │
└───────────────────────────┬──────────────────────────────────┘
                            │ 事件 / 轨迹 / 可见性
┌───────────────────────────▼──────────────────────────────────┐
│ 感知层：运动传感器                                            │
│  变化检测 → 目标跟踪 → 光流/点跟踪 → 形状分割                │
│  输出：tracks / events / global（带 as_of/conf/ttl/source）   │
└──────────────────────────────────────────────────────────────┘
```

### 0.0.4 既往用到的具体工具（原始设计里点名的）

| 类别 | 工具/算法 | 原始设计中的用途 |
|---|---|---|
| 单图寻路 | A*、JPS | 小图精确最短路；大图 JPS 加速 |
| 大图寻路 | HPA* | 分簇 + 抽象图 + 局部细化；快约一个数量级、路径接近最优 |
| 动态寻路 | D* Lite | 动态障碍、局部重规划 |
| 多目标 | Dijkstra、TSP/VRP | 最近目标、收集路线 |
| 跨图 | 传送门图 + 每图 A* | 跨地图任务 |
| 地图表达 | Map Card、USG/4D 场景图、MASMap/TP-MDDN、MapNav | 给 LLM 的文本地图/语义地图 |
| 感知 | OpenCV、ByteTrack/OC-SORT、MobileSAM、DINOv2 | 变化检测、跟踪、分割、语义原型 |
| 评估 | 路径成功率、最优性差距、决策延迟、token/局、缓存命中率、过期率、下游胜率 | 地图系统 KPI |

> **注意**：原始设计里的 “USG/4D 场景图” 是 3D/4D 语义地图概念。本次已明确 **只做 2D**，因此不采用 4D 场景图；只保留 2D 语义地图/拓扑图/栅格图的思想。

### 0.0.5 supermemory 云端库读到了什么

本次读取了 supermemory 的 `repo_deepseek_write_helper__4dc115e8a8d58c9f` 容器（38 条会话捕获）。结论：

- **没有独立的地图系统设计文档**；绝大多数是 dsh-screen-eyes 的视觉管线、分组、SAM、备份、排障会话。
- 地图只以“排除项”出现：v0.3.0 明确“不做 SAM2/OCR/开放词表/全屏热图/地图/反射”。
- 有一条会话摘要提到 `game_profile` 表里预留 `地图 ID`，但没有展开。
- 因此：**地图系统的权威既往信息在 opencode-mem 的 6 条记忆里，不在 supermemory 里**。

### 0.0.6 第一轮 2D 修正（已被 §0.0.7 覆盖）

| 项目 | 旧设计 | 本次 2D 修正 |
|---|---|---|
| 维度 | 提到 3D/4D 场景图、USG | **只做 2D**；3D 全部移出范围 |
| 导航结构 | 提到 navmesh/大世界 | **2D 栅格 + 2D 路点图 + 2D 传送图 + 2D 经验图**；不做 3D navmesh |
| 工具 | Recast/Detour 曾在候选 | **不作为核心依赖**；2D 网格足够，连续 2D 可选 2D 多边形导航 |
| 坐标 | `grid/world/normalized` | 明确为 `grid2d/world2d/normalized2d`；无 z 轴 |
| 地图卡 | 通用 | 所有坐标显式标注为 `(x,y)`，不出现高度/楼层 |
| 视觉提取 | 通用视觉 | 只做 2D 俯视/等距/横版截图；不做深度、点云、3D 重建 |

### 0.0.7 2026-11-06 最终决策（本文件的最高优先级）

以下决策覆盖后面章节中任何旧的 “v1/暂缓/不做” 表述；后续施工以本节为准。

| # | 决策 | 含义 |
|---|---|---|
| 1 | **全量 2D，不砍功能** | 覆盖俯视/等距、横版重力、2D 沙盒、2D 射击/动作、解谜/交互图、车道/赛道、网格第一人称、点击式第一人称；不设 v1/v2 功能裁剪 |
| 2 | **人工导入优先，AI 自动生成第二** | 支持 Tiled TMX、LDtk、RPG Maker MV/MZ、CSV/JSON、截图/小地图、游戏数据解包、内置编辑器；AI 自动提取/学习作为第二条路 |
| 3 | **混合存储 + 多坐标，AI 优先** | BASE=JSON+bitboard/RLE，DYN=SQLite，LOG=JSONL+zstd；每图一个 canonical + 多 derived；以 AI 查询/推理便利为第一目标；备选方案见 `dsh-map-storage-coordinate-options.md` |
| 4 | **沙盒持久修改进 VAR（save-scoped）** | 挖掉/建块/永久破坏写 VAR，带 chunk diff；不新增第五层；BASE 不变 |
| 5 | **chunk = 64×64** | 1024×1024=256 chunk；加载、HPA* 脏区、VAR diff、压缩的平衡点 |
| 6 | **AI 通过外部反射层试错/测试** | 跳跃参数、交互点由 AI 规划、外部反射层发键鼠、screen-eyes 视觉反馈；地图插件只记录/校验，不自己实现输入 |
| 7 | **BASE 完成后冻结；VAR 可随时自动写** | AI 可写 BASE（draft）；标记 `completed` 后不可改；后续修正走 VAR（可随时自动写/改写）；结构变更才开新 BASE 版本 |
| 8 | **本地 VLM 下载后默认开启** | 首次安装不下载；DSH 设置页点“下载模型”后自动启用；可随时关闭 |
| 9 | **DSH 可视化设置页覆盖全部** | 本地 VLM、导入/标定、路径/缓存参数、地图查看/调试、冲突/版本/回滚 |
| 10 | **依赖全部允许、按需下载** | Node/Python/.NET/Rust/WASM/C++/SQLite/LMDB/ONNX/llama.cpp；核心自包含；截图复用 screen-eyes、输入复用反射层；模型/可选运行时按需下载 |
| 11 | **CBS + ORCA 都进核心** | CBS 做小队全局无碰撞；ORCA 做局部避让；Flow Field 做群体 |
| 12 | **精度优先，取消硬 token 门禁** | token 优化只做附加指标；不为省 token 牺牲地图/路线/交互正确性 |
| 13 | **按子系统并行** | 数据/存储、导航、视觉/提取、DSH UI/集成、QA 五条线并行；功能不砍 |
| 14 | **打包延后，但边界先定** | 最终打包等插件完成再定；现在先按“核心 + 视角包 + 游戏适配器”划边界，避免后期拆不动 |
| 15 | **截图复用 screen-eyes，输入用外部反射层** | 地图插件不重复实现捕获；通过 CaptureAdapter 取 screen-eyes 帧；通过 ReflexAdapter 请求试跳/交互；两者缺失时手动导入/只读模式仍可用 |
| 16 | **第一人称只做网格地牢 + 点击式** | 不做 Wolfenstein 类射线投射伪 3D；第一人称地图仍是 2D 网格/图 |
| 17 | **楼层=相互链接的地图** | 不设 `floor_id`；每层是独立 `map_id`，用 portal 图连接；跨层=跨图路线 |
| 18 | **AI 自动测试始终允许** | 不强制“测试模式”；但只在单机/离线环境；外部反射层限速/安全区；地图插件只规划/记录 |
| 19 | **全插件记忆可打包、跨机复用** | 地图记忆、反射记忆、视觉像素记忆、AI 适配记忆、DYN/日志/截图、模型权重全部可打包；默认全量，分享包可排除敏感 |
| 20 | **训练=试错+反射调整** | 外部大模型写/删/暂停反射脚本，自动测试学习游玩；反射脚本由反射模块制作，地图插件只存记忆/证据/接口 |
| 21 | **记忆包格式 MemoryPack** | manifest + maps/profiles/calibrations/experience/reflex/visual/adaptation/dyn/logs/screenshots/models/tests/docs；SHA256 + 可选签名 |
| 22 | **导入=设置页+CLI，预览后合并** | dry-run 预览；冲突选 merge/replace/keep-both/skip；校验后自动加载；失败回滚 |
| 23 | **AI 友好=全部** | 统一工具 API/稳定 ID、自然语言别名/语义搜索、自描述文档/示例、可解释路线/失败原因 |

> **阶段说明**：第 19–22 项（MemoryPack/训练共享/导入导出）是**后期目标**；本期只做“可打包标准 + 接口预留”（字段、哈希、路径、签名、MemoryProvider），**不实现完整导出/导入 UI**。第 23 项是当前设计原则。

> **阅读顺序**：先看本节 → §1.10 模块关系图 → §1.14 2D 类型适配 → §2.1 依赖图 → §4.9/§4.10 导航 → §5.0 存储对比 → §6.10 DSH 设置页 → §7 精度优先 → §10 并行路线。

---

## 0.1 什么是 2D 地图系统

### 0.1.1 用一句人话解释

> **地图系统 = 给 AI 的一本“可查询的离线攻略” + 一个“本地导航员”。**
>
> AI 不需要把整本攻略读进上下文；它只需要问：“我在哪？附近有什么？去铁匠铺怎么走？现在哪条路不通？”  
> 地图系统在本地数据库里查、在本地图图上算，然后把**一句结论**还给 AI。

### 0.1.2 它回答的 5 个问题

| 问题 | 地图系统的回答 | 典型工具调用 |
|---|---|---|
| 我在哪？ | 当前区域/坐标/最近 POI | `map({op:"where"})` |
| 附近有什么？ | 半径 R 内的 POI/资源/敌人/出口 | `map({op:"near", at, radius})` |
| 去 X 怎么走？ | 地标序列 + 代价 + 风险 + ETA | `nav({op:"route", from, to})` |
| 发生了什么变化？ | 自上次查询以来的增量 | `map({op:"delta", since})` |
| 下一步去哪？ | 2–3 个候选目标 + 理由 + 代价 | `map({op:"suggest"})` |

### 0.1.3 为什么 LLM 需要它（5 个硬限制）

1. **上下文限制**：一张 1024×1024 的地图，逐格写进上下文是几十万 token；地图必须外置。
2. **空间推理弱**：模型不擅长在坐标网格里做多步路径搜索；它会把 A* 算错、把墙当成路。
3. **延迟不匹配**：模型首字 0.5–3s，不能进 20–50Hz 的反射循环；路径必须本地算。
4. **记忆不可靠**：模型不会自动记住上一局的敌人位置；地图必须持久化。
5. **成本敏感**：每轮都发截图/全图，token 成本高；地图卡 + 增量可以把单轮压到几百 token。

### 0.1.4 2D 地图的八种形态（全量覆盖）

| 形态 | 例子 | canonical 坐标 | 数据结构 | 寻路 |
|---|---|---|---|---|
| **俯视方格** | RPG Maker、塔防、roguelike、部分 RPG | `grid2d` | 2D 栅格 + tile 属性 | A*/JPS/HPA* |
| **等距** | RTS（红警2）、等距 RPG | `isometric2d` + `grid2d` | 2D 栅格 + 等距变换 | 栅格 A* + 坐标变换 |
| **横版重力** | 平台跳跃、银河城 | `world2d` | 2D 碰撞 + jump links/单向平台/梯子 | 平台图 A* + 跳跃弧线 |
| **2D 沙盒** | Terraria/Starbound 类 | `grid2d` chunked | 动态 tile + 流体/可破坏 | 分块 A*/HPA* + 脏区 |
| **2D 射击/动作** | 俯视/横版射击、双摇杆 | `world2d` 或 `grid2d` | 碰撞 + 掩体/视线 | A*/流场 + 局部避让 |
| **解谜/交互图** | 点击式冒险、视觉小说 | `graph2d` | 房间/hotspot/条件边 | 图最短路 + 交互 |
| **车道/赛道** | MOBA、塔防、2D 竞速 | `lane2d` | 车道/waypoint/spline | 车道图 + 局部避让 |
| **网格第一人称** | 世界树迷宫类 | `grid2d` + `facing` | 格子 + 朝向/门/事件 | 格子图 + 转向代价 |

**覆盖承诺**：

- 表中是“已知大类”；遇到未列出的 2D 类型，用 `profile` 扩展 + Adapter 接入，**不得以“不在表里”为由砍掉**。
- 所有类型共享 BASE/VAR/DYN/LOG、ID、查询、审计、回滚；差异只在 profile/Adapter/导航算法。

**视角复用规则**（用户确认）：

- 所有**俯视**游戏共用一套地图逻辑（`grid2d` / `isometric2d`）。
- 所有**侧视/横版**游戏共用一套地图逻辑（`world2d` + 重力/跳跃）。
- 所有**2D 第一人称**（网格地牢/点击式）可和俯视共用一套地图；区别只在 **View/Interaction Adapter**：交互从“主角个体”换成“鼠标/准星/朝向”。
- 点击式/解谜用 `graph2d`；车道/赛道用 `lane2d`；沙盒用 chunked `grid2d`。

---

## 0.2 2D 地图系统的作用

### 0.2.1 对 AI 的作用

- **把“空间问题”变成“查表问题”**：AI 只选目标，工具返回地标和代价。
- **把“记忆问题”变成“数据库问题”**：BASE/VAR/DYN/LOG 持久化，跨会话不丢。
- **把“感知问题”变成“增量问题”**：只把变化写进 DYN，不重复描述全图。
- **把“成本问题”变成“缓存问题”**：常用路线、最近 POI、区域摘要全部缓存。

### 0.2.2 对插件的作用

- 给 dsh-screen-eyes 提供“空间语义层”：屏幕之眼回答“看到什么”，地图回答“在哪里、怎么走”。
- 给未来的反射层提供“路径/距离/视线/掩体”查询。
- 给评估提供“路径成功率/最优性/延迟/token”指标。

### 0.2.3 不做什么（非目标）

- **不做 3D**：不做深度图、点云、体素、3D navmesh、3D 场景图、楼层/高度。
- **不做“无审计的全自动”**：AI 可以自动提取/标注/写入，但每次写入必须带 `source/conf/version`，可审计、可撤销、可回滚；人工只做主动纠正，不做强制逐条确认。
- **不做 FPS 微操**：不做自动瞄准/自动施法/反应型操作；地图只负责空间/交互，不负责战斗微操。
- **不接管插件其他部分**：本文只规划地图系统与 DSH 的接口；不规划 screen-eyes 的捕获/跟踪/语义原型内部实现。
- **不做在线反作弊游戏**：只用于单机/离线/自建环境。

---

## 0.3 设计原则（11 条，后续评审按这 11 条打分）

1. **地图是外部数据库，不是上下文。** 上下文只放地图卡/路线结论/增量。
2. **导航图与语义图分离。** 栅格/路点图负责“怎么走”；语义图负责“这是什么”；用 ID 关联。
3. **AI 选目标，工具算路径。** 绝不让模型心算 A* 或逐格坐标。
4. **只给结论，不给几何。** 默认返回地标 + 代价 + 风险；完整折线只放 `meta`。
5. **BASE 不可变，VAR/DYN 叠加，LOG 只追加。** 任何“永久变化”必须走 VAR/BASE，不许堆在 DYN。
6. **一切带来源。** 每条数据有 `source/conf/as_of/ttl/version`；区分 `observed_now/last_known/inferred`。
7. **稳定 ID，永不复用。** 实体死亡后 ID 退休；新实体新 ID；避免 screen-eyes 里“ID 复用导致旧结果写新对象”的 bug。
8. **增量优先。** 只发生变化的 DYN 进入上下文；默认不发全图。
9. **本地优先。** OCR/分割/分类/寻路/本地 VLM 全部本地；云端模型只做冷启动/冲突裁决，且默认关闭；本地 VLM 下载后默认开启。
10. **正确性优先。** 先保证地图/路线/交互正确，再谈延迟/缓存/token；token 只做附加指标，不作为发布门禁。
11. **AI 全自动 + 审计。** AI 自动提取/标注/试跳/写入；人工只做主动纠正；所有写入带 `source/conf/version`，可追溯/可回滚。

---

## 0.4 制作前的环境准备

### 0.4.1 硬件（本机基准）

| 项目 | 最低 | 推荐 | 说明 |
|---|---|---|---|
| CPU | 4 核 | 8 核+ | 寻路 worker + 视觉 worker + 主线程 |
| 内存 | 16GB | 32GB | 2D 地图本身很小；大头是 OCR/VLM/截图缓存 |
| GPU | 无 | RTX 4060 Laptop 8GB | 可选；本地 VLM/分割用；CPU 也能跑 OCR/2D 寻路 |
| 磁盘 | 5GB | 20GB | 地图、日志、模型、测试夹具 |
| 显示 | 1080p | 双屏 | 游戏窗口 + 调试窗口 |

> 本机已知：RTX 4060 Laptop 8GB + 32GB RAM。2D 地图系统不需要大显存；即使只用 CPU，A*/HPA* 也足够快。GPU 只用于可选的 OCR/VLM/分割。

### 0.4.2 软件

| 软件 | 版本 | 用途 |
|---|---|---|
| Windows | 10 2004+ / 11 | 屏幕捕获、窗口 API |
| Node.js | 20+ | DSH 插件运行时 |
| pnpm / npm | 最新 | 依赖管理 |
| .NET SDK | 10（可选） | 如果复用 screen-eyes 的 C# helper 做捕获/图像处理 |
| Python | 3.10+ | 离线 Map Forge、OCR、评估脚本 |
| Rust / wasm-pack | 最新（可选） | 高性能 A*/HPA*/图算法→WASM |
| C++ 工具链 | MSVC/CMake（可选） | 原生依赖/预编译库 |
| ONNX Runtime | 最新（可选） | 本地 OCR/分割/VLM |
| llama.cpp / GGUF | 最新（可选） | 本地 VLM |
| SQLite | 3.35+ | 地图库、DYN、LOG、缓存 |
| Git | 最新 | 版本管理、备份 |
| DSH | 本机已安装 | 插件宿主；web profile 已存在 |
| 7-Zip / zstd | 最新 | 备份、压缩 |

### 0.4.3 DSH 侧确认

本机已确认：

- DSH 安装在 `C:\Users\15689\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh`。
- profile 目录：`C:\Users\15689\.dsh\profiles\web`（还有 `headless`）。
- `web` profile 已加载 `dsh-screen-eyes`，可作为插件开发参照。
- 插件契约：`dsh.plugin.json` 的 `entry.inject` + `@deepseek-ai/dsh-tools` 的 `defineTool` + `ctx.tools.register`。
- 可用服务：`tools`、`attachments`、`sessionController`；地图插件建议再注入 `systemPrompt`，可选 `tokenMeter`。
- **可视化设置页**：DSH Web/Desktop 支持 `dsh.client` + `./client` bundle + `ctx.slots`；地图插件用 `plugins.bundle.config`/`plugins.item`/`plugins.tab` 注册设置页。Headless 无 UI，设置页只在 Web/Desktop 加载。
- 设置页构建产物：`lib/client.js`（browser bundle）；Host 侧仍走 `src/index.js`。
- **外部依赖**：`dsh-screen-eyes`（截图）和反射模块（键鼠/试跳）是适配器依赖；缺失时 `CAPTURE_UNAVAILABLE`/`INPUT_UNAVAILABLE`，手动导入/地图查询仍可用。

### 0.4.4 工作区建议

```text
D:\deepseek write helper\
├─ dsh-map\                     # 新插件（本文主角）
│  ├─ dsh.plugin.json
│  ├─ cordis.patch.yml
│  ├─ package.json
│  ├─ src\
│  │  ├─ index.js               # 插件入口：注册工具/提示词/生命周期
│  │  ├─ config.js
│  │  ├─ state.js
│  │  ├─ tools\
│  │  │  ├─ spec.js             # map/nav 两个工具的 schema
│  │  │  └─ route.js            # action 分发
│  │  ├─ map\
│  │  │  ├─ schema.js           # JSON schema + 校验
│  │  │  ├─ store.js            # SQLite/JSON 读写
│  │  │  ├─ merge.js            # BASE+VAR+DYN 合并
│  │  │  ├─ card.js             # Map Card 渲染
│  │  │  ├─ delta.js            # 增量协议
│  │  │  └─ profile.js          # Map Profile/视角适配
│  │  ├─ nav\
│  │  │  ├─ grid.js             # 2D 栅格/邻接/代价
│  │  │  ├─ astar.js            # A*
│  │  │  ├─ jps.js              # JPS/JPS+
│  │  │  ├─ hpa.js              # HPA* 分簇
│  │  │  ├─ dstar.js            # D* Lite
│  │  │  ├─ theta.js            # 2D any-angle（可选）
│  │  │  ├─ flow.js             # Dijkstra map/flow field
│  │  │  ├─ experience.js       # 经验路网
│  │  │  ├─ portal.js           # 2D 跨图传送图
│  │  │  ├─ platform.js         # 横版 jump links/平台图
│  │  │  ├─ interaction.js      # 第一人称/点击式交互
│  │  │  ├─ lane.js             # 车道/赛道
│  │  │  ├─ cbs.js              # CBS 多智能体
│  │  │  ├─ orca.js             # ORCA 局部避让
│  │  │  └─ cache.js            # 路线/距离场缓存
│  │  ├─ extract\
│  │  │  ├─ minimap.js          # 小地图检测/标定
│  │  │  ├─ tiles.js            # tile 分类
│  │  │  ├─ ocr.js              # PaddleOCR/RapidOCR 适配
│  │  │  ├─ vlm.js              # 本地 VLM 按需加载
│  │  │  ├─ autotest.js         # AI 试跳/交互测试
│  │  │  └─ forge.js            # 离线地图构建 CLI
│  │  └─ client\
│  │     ├─ index.tsx           # DSH 设置页/地图预览
│  │     └─ MapSettingsPage.tsx
│  ├─ lib\
│  │  └─ client.js              # 浏览器 bundle（构建产物）
│  ├─ models\                   # 按需下载的模型（不进 Git）
│  ├─ downloads\                # 下载缓存/断点续传
│  ├─ maps\                     # 地图数据（可按游戏分目录）
│  ├─ tests\
│  │  ├─ fixtures\              # 合成地图/截图/黄金数据
│  │  ├─ unit\
│  │  ├─ integration\
│  │  └─ bench\
│  └─ docs\
├─ dsh-screen-eyes\             # 已有视觉插件（只读参照，不在本文改造）
└─ backups\                     # 改动前备份
```

### 0.4.5 数据与权限准备

- **只读优先**：地图构建阶段默认不写游戏目录，只写 `~/.dsh/dsh-map/` 和工作区 `maps/`。
- **路径白名单**：插件只允许读写 `~/.dsh/dsh-map/`（含 `models/`、`downloads/`）、`<workspace>/maps/`、`<workspace>/tests/fixtures/`；其他路径拒绝。
- **不注入游戏**：只用屏幕捕获/截图/导入文件；不注入 DLL、不读游戏内存。
- **合规**：只用于单机/离线/自建环境；不要在带反作弊的在线游戏中使用。
- **备份**：任何批量改动前先 `Copy-Item` 备份，并记录 SHA256；回滚脚本必须存在。

### 0.4.6 模型与工具准备（按需下载，下载后启用）

| 用途 | 首选 | 备选 | 备注 |
|---|---|---|---|
| OCR | RapidOCR（ONNX，轻量） | PaddleOCR | 中文/英文/数字；CPU 可跑 |
| 2D 分割 | OpenCV 颜色/轮廓/连通域 | MobileSAM | 地图提取以确定性 CV 为主 |
| 2D 检测 | 颜色 blob/模板匹配 | YOLOX/RT-DETR | 只在需要时上检测器 |
| 语义嵌入 | DINOv2（小模型） | 颜色直方图 | 原型库/相似 POI |
| 本地 VLM | Qwen3-VL 4B Q4 | MiniCPM-V 1.3B | 只处理低置信语义；**下载后默认开启**，可在 DSH 设置页关闭 |
| 云端 | DeepSeek | — | 只做冷启动/冲突裁决；默认关闭 |

### 0.4.6b 依赖与按需下载（用户已确认：全部允许、按需下载）

| 依赖 | 形态 | 何时下载 | 备注 |
|---|---|---|---|
| Node/NPM 核心 | 插件包 | 安装时 | 主体、SQLite、worker |
| dsh-screen-eyes | 外部插件/helper | 安装时/已存在 | 截图；地图插件不重复捕获 |
| 反射模块 | 外部插件 | 后期 | 键鼠/试跳/交互；地图插件只规划/记录 |
| Python 离线工具 | 独立运行时/嵌入包 | 首次用 Map Forge/OCR 时 | 可打包 embeddable Python |
| .NET/C# helper | 自包含 exe 或 runtime | 首次用捕获/图像处理时 | 复用 screen-eyes helper 时按需 |
| Rust/WASM 寻路 | npm 包/WASM | 安装时或首次大图查询 | 可选加速；纯 JS 回退 |
| 原生 C++ | 预编译 DLL | 首次使用对应功能 | 只选成熟库；校验签名/哈希 |
| SQLite | Node 原生模块 | 安装时/按需 | 预编译多版本；失败回退纯 JS/WASM |
| LMDB/RocksDB | 原生模块 | 可选 | 仅在需要 KV 后端时 |
| ONNX Runtime | 原生/WASM | 首次用本地模型 | CPU/DirectML |
| llama.cpp/GGUF | 原生/WASM | 首次用本地 VLM | 可选；支持 CPU/GPU |
| VLM/OCR 模型 | 模型文件 | 用户点“下载模型”时 | 断点续传、SHA256、离线导入 |

**下载器要求**：

- 进度条 + 取消/续传；失败可重试。
- SHA256/签名校验；下载源可配置（官方/镜像）。
- 离线安装包：允许用户手动放入模型目录。
- 下载完成后自动注册；本地 VLM 默认开启（用户可关）。
- 不把模型/运行时放进 Git；不随插件包分发大文件。

### 0.4.7 测试数据准备

- **合成地图**：空地图、迷宫、房间、走廊、瓶颈、动态障碍、等距地图、横版平台地图、六边形地图、沙盒 chunk 地图、点击式交互图、车道图。
- **真实截图**：复用 `dsh-screen-eyes/tests/fixtures/` 的 RPG 房间、PvZ、FNF、Mahodoru 截图，作为“小地图/地图提取”的负样本与正样本。
- **黄金地图**：手工标注 10 张 2D 地图（每张含 walkable/POI/路线/期望路径），作为回归基准。
- **模糊测试**：随机生成 1000 张 2D 栅格，随机起点/终点/障碍，对比 A* 与 Dijkstra。

---

## 0.5 术语表（新人先看）

| 术语 | 含义 |
|---|---|
| **BASE** | 基准地图：地形、道路、固定建筑、POI、出生点等永久/版本化数据 |
| **VAR** | 状态变体：任务/阶段/天气导致的永久变化（桥断、门开、基地被毁）；也承载沙盒的 save-scoped 永久修改（挖掉/建块） |
| **DYN** | 动态缓存：当前局的临时事实（敌人最后位置、临时障碍、波次、流体），带 TTL |
| **LOG** | 事件日志：append-only，用于回放/学习/评估，不注入上下文 |
| **Map Card** | 给 LLM 的行式地图视图；固定 section、稳定 ID、只给结论 |
| **POI** | Point of Interest：商店、铁匠铺、Boss 房、传送点、资源点 |
| **Choke** | 咽喉/瓶颈：窄路口、桥、门洞 |
| **Portal** | 跨图传送点：楼梯、洞口、传送门 |
| **Nav Graph** | 导航图：栅格/路点/可见图，负责“怎么走” |
| **HPA*** | 分层 A*：分簇 + 抽象图 + 局部细化 |
| **JPS** | 跳点搜索：利用路径对称性剪枝，2D 均匀代价栅格上比 A* 快一个数量级 |
| **D* Lite** | 动态 A* 变体：障碍变化时增量重规划 |
| **Theta*** | 2D any-angle：允许任意角度直线，路径更平滑 |
| **Dijkstra Map** | 从目标反向算出的距离场；任意位置“下坡”即到目标 |
| **Flow Field** | 流场：每个格子一个方向向量，适合大量单位共享目标 |
| **Experience Graph** | 经验路网：从实际行走/玩家示范中学习到的路点/边，带时间/风险/成功率 |
| **View/Interaction Adapter** | 视角/交互适配器：俯视、横版、第一人称、点击式共用同一张地图，只换显示与交互方式 |
| **Jump Link** | 跳跃链接：横版地图中两个平台之间的有向边，带最大跳高/跳远/耗时/能力要求 |
| **Chunk** | 地图分块：默认 64×64 tile；用于加载、脏区、VAR diff、压缩 |
| **CBS** | Conflict-Based Search：多智能体全局无碰撞路径；高层冲突树 + 低层单 agent A*；最优但指数复杂度，适合 ≤8 单位 |
| **ORCA** | Optimal Reciprocal Collision Avoidance：局部速度障碍避让；10–20Hz，实时平滑，不解决全局路径 |
| **Hotspot** | 点击式/第一人称交互点：可点击/可交互的对象，带动词、范围、条件 |
| **TTL** | Time To Live：数据有效期 |
| **conf** | 置信度 0–1 |
| **last_known** | 最后已知位置（迷雾中不能当“现在”） |
| **as_of** | 数据观测时刻 |
| **Route Cache** | 路线缓存：相同起点/终点/版本直接返回 |
| **Token Budget** | 单轮/单局 token 参考值；只做统计/优化，不作为硬门禁（本工程精度优先） |
| **Prefix Cache** | 提供商的前缀 KV 缓存；要求从第 0 个 token 起完全一致 |
| **PTC** | DSH 的 Programmatic Tool Calling 模式：只暴露 `run_code`，中间结果不进上下文 |

---

## 0.6 新人第一周任务（最小闭环，不是功能裁剪）

| 天 | 任务 | 产出 | 验收 |
|---|---|---|---|
| Day 1 | 读本文件 §0–§2；跑通 DSH 插件骨架 | `dsh-map` 能加载，`map({op:"status"})` 返回 `ok` | DSH 重启后工具可见 |
| Day 2 | 建 SQLite schema + 导入一张手写 8×8 地图 | `maps/test/base.json` + `map.db` | schema 校验通过 |
| Day 3 | 实现 A* + 单元测试 | `nav/astar.js` | 与 Dijkstra 对比 1000 张随机图，代价 100% 一致 |
| Day 4 | 实现 Map Card + `map({op:"card"})` | 一张 ≤200 token 的地图卡 | 模型能读懂，ID 不重复 |
| Day 5 | 实现 `nav({op:"route"})` + 路线缓存 | 一条 ≤80 token 的路线 | 路径成功率 100%，缓存命中 ≥80% |
| Day 6 | 写 10 个集成测试 + 1 个基准 | `tests/integration` | 全部通过，p95 延迟达标 |
| Day 7 | 复盘 + 更新文档 + 备份 | `docs/week1.md` + SHA256 | 评审通过 |

---

# 1. 2D 地图系统的具体结构

## 1.1 八层架构（L0–L7，2D 全量版）

```mermaid
flowchart TB
  subgraph L0[L0 采集/导入层]
    CAP[ScreenEyes 捕获适配]
    REFLEX[外部反射层输入]
    IMPORT[文件导入 TMX/LDtk/RPGM/CSV]
    MANUAL[人工标注/编辑器]
    AUTO[AI 自动提取/学习/试错]
  end

  subgraph L1[L1 地图数据层]
    PROFILE[Map Profile 视角/移动模型]
    BASE[BASE 基准图]
    VAR[VAR 状态变体 + save diff]
    DYN[DYN 动态缓存]
    LOG[LOG 事件日志]
  end

  subgraph L2[L2 世界快照层]
    MERGE[合并器 BASE+VAR+DYN]
    SNAP[只读快照 WorldSnapshot]
  end

  subgraph L3[L3 导航层]
    GRID[2D 栅格/路点图]
    HPA[HPA* 分层图]
    EXP[经验路网]
    PORTAL[2D 传送图]
    FLOW[Dijkstra Map/Flow Field]
  end

  subgraph L4[L4 查询服务层]
    ROUTE[route/reach/nearest]
    SPACE[los/cover/zone]
    EVAL[路径评估/代价模型]
  end

  subgraph L5[L5 表达层]
    CARD[Map Card]
    DELTA[增量协议]
    ROUTE_TEXT[路线结论]
  end

  subgraph L6[L6 DSH 工具层]
    MAP_TOOL[map 工具]
    NAV_TOOL[nav 工具]
    PROMPT[systemPrompt 微契约]
    SETTINGS[DSH 设置页/可视化按钮]
  end

  subgraph L7[L7 视角/交互适配层]
    VIEW[View Adapter<br/>俯视/等距/横版/第一人称]
    INTERACT[Interaction Adapter<br/>proximity/raycast/mouse/graph]
    INPUT[Mouse/Facing/Hotspot]
  end

  LLM[AI/DeepSeek]

  CAP --> AUTO
  REFLEX --> AUTO
  CAP --> BASE
  IMPORT --> BASE
  MANUAL --> BASE
  AUTO --> BASE
  PROFILE --> BASE
  BASE --> MERGE
  VAR --> MERGE
  DYN --> MERGE
  MERGE --> SNAP
  SNAP --> GRID
  GRID --> ROUTE
  ROUTE --> CARD
  CARD --> MAP_TOOL
  MAP_TOOL --> VIEW
  VIEW --> LLM
  LLM -->|目标/查询/观测| MAP_TOOL
  MAP_TOOL -->|观测写入| DYN
  DYN --> LOG
  BASE --> LOG
  VAR --> LOG
  PROFILE --> GRID
  PROFILE --> VIEW
```

**读图顺序**：

1. 地图数据从 L0（screen-eyes 截图/导入/人工/AI 自动）进入 L1；`Map Profile` 声明这张图是俯视/等距/横版/第一人称/点击式/车道，决定 canonical 坐标和导航模型。键鼠输入不在 L0 内，由外部反射层通过 `ReflexAdapter` 提供。
2. L1 的 BASE/VAR/DYN 在 L2 合并成一份**只读快照**；查询永远读快照，不读半更新状态。
3. L3 在快照上建 2D 导航图（栅格/路点/跳跃链接/传送/经验图/车道）；L4 提供路线/空间/交互查询。
4. L5 把结果压成“人/模型能读的一句话”；L6 通过 DSH 工具交给 AI。
5. L7 负责“视角/交互”：同一张地图，俯视用角色位置，横版用重力/跳跃，第一人称用朝向/射线，点击式用鼠标 hotspot；它只改输入/显示，不改地图真值。
6. AI 的目标/观测回到 L6，观测写 DYN，DYN 追加 LOG；AI 自动提取/试错写 BASE 候选 + LOG，人工可纠正。

## 1.2 四大数据模块（本文的“四大模块”）

| 模块 | 一句话 | 是否可变 | 生命周期 | 典型大小 |
|---|---|---|---|---|
| **BASE** | 这张图永久长什么样 | 只读（版本化） | 跟游戏/地图版本 | 10KB–5MB |
| **VAR** | 任务/阶段/存档导致的永久变化 | 只读（按条件/存档激活） | 跟存档/任务阶段 | 1KB–50MB（沙盒） |
| **DYN** | 这一局现在发生了什么 | 可写（TTL） | 跟对局/会话 | 1KB–10MB |
| **LOG** | 发生过什么（只追加） | 只追加 | 跟存档/评估周期 | 1MB–1GB |

### 1.2.1 BASE 的边界

**放 BASE**：

- 地形、墙、水、道路、桥、楼梯、门框。
- 固定建筑、塔位、资源点、出生点、Boss 房、商店、传送点。
- 区域划分（广场/商店街/矿区）、咽喉、POI。
- 预计算的距离矩阵、区域邻接、路线宏。

**不放 BASE**：

- 敌人当前位置、临时障碍、掉落物、技能特效。
- 任务进行中的门开/桥断（放 VAR）。
- 玩家本局的临时标记（放 DYN）。

### 1.2.2 VAR 的边界

**放 VAR**：

- 任务 Q12 完成后，桥从“断”变“通”。
- 基地被毁后，某区域从“安全”变“敌对”。
- 夜晚/天气导致的路径变化（如果游戏有永久/半永久状态）。
- 多周目/难度导致的布局变化。
- **2D 沙盒的存档级永久修改**：挖掉的 tile、玩家建的块、永久破坏的墙；`scope: "save"` + 64×64 chunk diff。

**VAR 的形态**：一组“覆盖补丁”，不是完整第二张地图；支持 `quest/phase/time/weather/save` 多种 scope。

```json
{
  "var_id": "v_save_slot1_world",
  "map_id": "sandbox_01",
  "scope": "save",
  "priority": 10,
  "when": { "save": "slot1" },
  "chunks": [
    {
      "cx": 2, "cy": 3,
      "tiles": [ { "x": 30, "y": 24, "from": "wall", "to": "floor" } ],
      "entities": [ { "op": "add", "id": "B9", "kind": "block", "pos": [31, 24] } ]
    }
  ],
  "portals": [ { "op": "enable", "id": "X2" } ],
  "meta": { "source": "ai|human", "confidence": 0.98, "version": 12 }
}
```

### 1.2.3 DYN 的边界

**放 DYN**：

- 敌人/友军最后已知位置、可见性、置信度。
- 临时障碍（箱子、路障、火墙）、临时安全区。
- 资源剩余量、掉落物、可交互物状态。
- 任务事件（“Boss 第 2 阶段”“桥被炸”）。
- 沙盒的**瞬时**流体/掉落方块/爆炸碎片（不是存档级永久修改；永久修改走 VAR）。

**TTL 基准**（沿用旧记忆，按需调整）：

| 类型 | TTL | 说明 |
|---|---|---|
| 弹道/技能特效 | 0.2s | 不参与寻路，只做危险提示 |
| 移动单位 | 2–5s | 超过则 `last_known` |
| 建筑/固定单位 | 30s | 变化慢 |
| 临时障碍 | 20s–2min | 按游戏调整 |
| 任务事件 | 按 scope | `match/save/session` |
| 地形 | ∞ | 只在 BASE/VAR |

### 1.2.4 LOG 的边界

**放 LOG**：

- 地图加载/版本切换。
- 观测事件、实体出现/消失/移动、POI 发现。
- 路线请求/结果、动作执行/结果。
- 冲突、错误、降级。

**不放 LOG**：

- 原始截图（默认不存；需要时单独存 `artifacts/`，并脱敏）。
- 大段自然语言对话（那是会话日志的事）。

## 1.3 运行时子系统

| 子系统 | 职责 | 主要文件 | 线程 |
|---|---|---|---|
| **Capture/Import** | 截图、文件导入、手工标注 | `src/extract/*` | 视觉 worker |
| **Map Forge** | 从截图/文件构建 BASE、校验、发布 | `src/extract/forge.js` | 后台 CLI/worker |
| **Store** | SQLite/JSON 读写、WAL、迁移 | `src/map/store.js` | 主线程 + 写 worker |
| **Merge** | BASE+VAR+DYN → 只读快照 | `src/map/merge.js` | 主线程（轻量） |
| **Nav** | 建图、A*/JPS/HPA*/D* Lite/经验图 | `src/nav/*` | 寻路 worker |
| **Query** | route/reach/nearest/los/cover/zone | `src/nav/query.js` | 寻路 worker |
| **Card** | Map Card/增量/路线文本 | `src/map/card.js` | 主线程 |
| **Tools** | `map`/`nav` 两个 DSH 工具 | `src/tools/*` | 主线程 |
| **Prompt** | systemPrompt 微契约/setup 契约 | `src/prompts.js` | 主线程 |
| **Metrics** | 延迟/命中率/token/错误 | `src/metrics.js` | 主线程 |

## 1.4 核心数据模型（2D）

### 1.4.1 BASE JSON 顶层

```json
{
  "schema": "dsh-map/1",
  "id": "rpg_m07",
  "game": "rpg_maker",
  "name": "铁匠铺街区",
  "version": 3,
  "hash": "sha256:...",
  "profile": {
    "perspective": "top_down",
    "movement": "grid8",
    "gravity": false,
    "abilities": [],
    "interaction": "proximity",
    "view": "top_down",
    "canonical": "grid2d"
  },
  "chunk": { "size": [64, 64], "count": [1, 1] },
  "coord": {
    "type": "grid2d",
    "unit": "tile",
    "size": [64, 48],
    "origin": [0, 0],
    "screen": [800, 450],
    "calibration": {
      "type": "affine2d",
      "matrix": [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
      "rmse": 0.8
    }
  },
  "layers": {
    "walkable": { "format": "bitboard", "path": "walkable.bin", "stride": 8 },
    "terrain": { "format": "rle", "path": "terrain.rle" },
    "liquids": { "format": "rle", "path": "liquid.rle" },
    "one_way": null,
    "ladders": null,
    "regions": [
      { "id": "R1", "name": "广场", "polygon": [[0,0],[12,0],[12,10],[0,10]], "tags": ["safe"] }
    ],
    "graph": { "nodes": "nav_nodes.json", "edges": "nav_edges.json" },
    "interaction": { "hotspots": "hotspots.json" },
    "lane": null
  },
  "entities": {
    "spawns":    [ { "id": "S1", "pos": [2,24], "lane": "A", "interval": 8 } ],
    "slots":     [ { "id": "T01", "pos": [12,20], "build": ["arrow","cannon"] } ],
    "resources": [ { "id": "M1", "pos": [40,20], "kind": "ore", "amount": 3 } ],
    "objectives":[ { "id": "G1", "pos": [60,24], "kind": "core", "hp": 100 } ],
    "pois":      [ { "id": "P0", "pos": [2,8], "kind": "home", "name": "家" }, { "id": "P1", "pos": [12,8], "kind": "shop", "name": "铁匠铺", "open": "day" } ],
    "hotspots":  [],
    "jump_links":[],
    "lanes":     [],
    "hazards":   []
  },
  "rules": {
    "fog": false,
    "team_size": 1,
    "build_grid": 1,
    "movement": "8dir",
    "corner_cutting": false,
    "gravity": false,
    "abilities": [],
    "interaction": "proximity"
  },
  "derived": {
    "chokes": [ { "id": "K1", "pos": [30,24], "width": 2 } ],
    "distances": { "format": "matrix", "path": "poi_dist.bin" },
    "routes": [
      { "id": "R.home_shop", "from": "P0", "to": "P1", "landmarks": ["K1","K2"], "time": 24, "risk": 0.1 }
    ]
  },
  "meta": {
    "status": "draft|completed",
    "source": "vision+manual+ai",
    "confidence": 0.92,
    "verified_at": "2026-11-06T12:00:00Z",
    "author": "map-forge",
    "completed_at": null,
    "completed_by": null,
    "freeze_hash": null
  },
  "ext": {}
}
```

### 1.4.2 字段说明（新人重点）

| 字段 | 必填 | 说明 |
|---|---|---|
| `schema` | 是 | 版本化 schema；不匹配直接拒绝 |
| `id` | 是 | 地图 ID；全局唯一，建议 `<game>_<map>` |
| `version` | 是 | 整数，每次发布 +1 |
| `hash` | 是 | BASE 内容 SHA256；缓存/路线失效依据 |
| `profile` | 是 | 视角/移动模型：`perspective/movement/gravity/abilities/interaction/view/canonical` |
| `chunk` | 是 | 分块：默认 `64×64`；`count=[宽/chunk, 高/chunk]` |
| `coord.type` | 是 | 2D：`grid2d` / `world2d` / `isometric2d` / `hex2d` / `graph2d` / `lane2d` / `normalized2d` |
| `coord.size` | 是 | `[宽, 高]`；栅格地图是列数/行数 |
| `coord.calibration` | 是 | 2D 仿射/单应矩阵 + RMSE；截图→地图坐标 |
| `layers.walkable` | 是 | 2D 可行走位图；bitboard 或 RLE |
| `layers.terrain` | 否 | 地形/代价；RLE |
| `layers.liquids` | 否 | 流体/水/岩浆；沙盒用 |
| `layers.one_way` | 否 | 单向平台（横版） |
| `layers.ladders` | 否 | 梯子/攀爬（横版） |
| `layers.regions` | 否 | 2D 多边形区域；用于 Map Card/查询 |
| `layers.graph` | 否 | 2D 路点/边；没有则从栅格自动生成 |
| `layers.interaction` | 否 | hotspot/交互点文件（点击式/第一人称） |
| `layers.lane` | 否 | 车道/赛道图（MOBA/TD/竞速） |
| `entities.hotspots` | 否 | 点击/射线交互点 |
| `entities.jump_links` | 否 | 横版跳跃/下落/攀爬链接 |
| `entities.lanes` | 否 | 车道/样条 |
| `rules.movement` | 是 | `grid4/grid8/free2d/platformer/hex/graph/lane` |
| `rules.corner_cutting` | 是 | 是否允许斜穿墙角；默认 `false` |
| `rules.gravity` | 是 | 横版/平台为 `true` |
| `rules.abilities` | 否 | `jump/double_jump/dash/climb/swim/glide/grapple` |
| `derived` | 否 | 预计算结论；可重建，不是真源 |
| `meta.status` | 是 | `draft`（可写）/`completed`（冻结，不可改） |
| `meta.source` | 是 | `manual/import/vision/ai/hybrid` |
| `meta.confidence` | 是 | 0–1；影响 Map Card 的 `?` 标记 |
| `meta.completed_at/by` | 否 | 冻结时间/操作者 |
| `meta.freeze_hash` | 否 | 冻结时的内容哈希；用于校验不可变 |
| `ext` | 否 | 游戏特定扩展；不得污染核心字段 |

### 1.4.3 DYN 事实 schema

```json
{
  "id": "E12",
  "map_id": "rpg_m07",
  "kind": "enemy",
  "pos": [72, 40],
  "zone": "R4",
  "state": "last_known",
  "owner": "enemy",
  "observed_at": 812.0,
  "last_seen": 812.0,
  "updated_at": 812.0,
  "conf": 0.7,
  "ttl": 5.0,
  "scope": "match",
  "source": "vision",
  "version": 1
}
```

| 字段 | 说明 |
|---|---|
| `kind` | `enemy/ally/npc/obstacle/resource/item/event/hazard` |
| `pos` | 2D `[x,y]`；未知写 `null`，不要编造 |
| `zone` | 所属区域 ID；用于“附近”查询 |
| `state` | `current/last_known/inferred/conflict/dead` |
| `observed_at` | 观测时刻（秒/ISO） |
| `conf` | 0–1；低于阈值不写或降权 |
| `ttl` | 秒；过期自动失效 |
| `scope` | `match/save/session` |
| `source` | `vision/import/manual/inferred` |
| `version` | 乐观并发版本 |

### 1.4.4 LOG 事件 schema

```json
{
  "seq": 12345,
  "t": 812.5,
  "type": "entity_move",
  "map_id": "rpg_m07",
  "actor": "vision",
  "session": "ses_...",
  "payload": { "id": "E12", "from": [72,40], "to": [68,41], "conf": 0.8 },
  "v": 1
}
```

事件类型至少包括：

`map_load/map_unload/var_activate/var_deactivate/dyn_write/dyn_expire/entity_spawn/entity_move/entity_despawn/poi_discover/route_request/route_result/action_result/ai_test/ai_label/profile_change/settings_change/conflict/error/degrade`。

## 1.5 2D 坐标系统（多表示，canonical + derived）

> **详细对比**：`C:\Users\15689\.opencode\plan\dsh-map-storage-coordinate-options.md`。  
> **决策**：混合 + hybrid 坐标，以 AI 查询/推理便利为第一目标；每张地图一个 canonical，其他按需变换。

### 1.5.1 坐标类型

| 坐标 | 用途 | 单位 | 示例 |
|---|---|---|---|
| **屏幕像素** | 截图/窗口 | px | `(640, 360)` |
| **小地图像素** | 小地图裁剪 | px | `(120, 80)` |
| **世界/栅格** | 地图数据/寻路 | tile | `(40, 20)` |
| **等距** | 等距 RTS/ARPG | `(u,v)` + 变换 | `(40, 20)` |
| **六边形** | 六边形战棋 | `(q,r)` / cube | `(3, -1)` |
| **图/节点** | 点击式/交互图 | node id | `room_12` |
| **车道** | MOBA/TD/竞速 | `(laneId,t)` | `(A, 0.42)` |
| **归一化 2D** | UI/overlay | 0–1 | `(0.625, 0.417)` |

**canonical 选择**：

| 游戏类型 | canonical |
|---|---|
| 俯视瓦片/RPG/roguelike | `grid2d` |
| 等距 RTS/ARPG | `isometric2d` + `grid2d` |
| 横版平台/银河城 | `world2d` |
| 2D 沙盒 | `grid2d` chunked |
| 网格第一人称 | `grid2d` + `facing` |
| 点击式/解谜 | `graph2d` |
| MOBA/TD/竞速 | `lane2d` |

### 1.5.2 变换链

```text
屏幕像素 --(裁剪/缩放)--> 小地图像素 --(仿射/单应)--> 世界坐标 --(量化)--> 栅格坐标
```

- **仿射 2D**：`[x'] = [a b tx] [x]`，`[y']   [c d ty] [y]`；适合无透视的俯视小地图。
- **单应 3×3**：适合有轻微透视/旋转的截图；仍然只处理平面，不涉及 3D。
- **等距变换**：
  - `screen_x = (wx - wy) * tile_w / 2`
  - `screen_y = (wx + wy) * tile_h / 2`
  - 反变换用于点击/标记。
- **六边形（axial）**：
  - `q = x`, `r = y`, `z = -q - r`（cube）
  - 距离 `= (|dq| + |dr| + |dz|) / 2`
  - 像素转换按 pointy/flat-top + size 选择公式。
- **图/车道**：节点/边或 `(laneId,t)`；屏幕坐标只用于显示。
- **校准**：至少 4 个控制点；计算矩阵；用 5 个检查点验证；`RMSE ≤ 1 tile`（或 ≤2% 地图尺寸）。
- **View Adapter**：屏幕/鼠标/朝向 → canonical；只做显示/输入，不改地图真值。

### 1.5.3 坐标校验

- 地图加载时做 round-trip：`world → screen → world`，误差 > 1 tile 直接拒绝。
- 分辨率变化时重新校准；不允许“猜一个比例”。
- 所有输出坐标带 `coord` 类型；Map Card 默认只输出栅格坐标，不输出屏幕像素。

## 1.6 ID 规范（非常重要）

### 1.6.1 前缀

| 前缀 | 对象 | 示例 |
|---|---|---|
| `S` | 出生点 | `S1` |
| `T` | 塔位/建造位 | `T01` |
| `M` | 资源点 | `M1` |
| `G` | 目标/核心 | `G1` |
| `P` | POI | `P1` |
| `K` | 咽喉 | `K1` |
| `R` | 区域/路线 | `R1` / `R.home_shop` |
| `E` | 实体（敌人/友军/NPC） | `E12` |
| `N` | 导航节点 | `N100` |
| `X` | 传送点 | `X2` |
| `Z` | 区域/zone | `Z3` |
| `H` | 交互 hotspot | `H12` |
| `PLAT` | 横版平台 | `PLAT_12` |
| `J` | 跳跃链接 | `J_12_18` |
| `L` | 车道 | `L_A` |

### 1.6.2 规则

1. **稳定**：同一对象跨帧/跨会话 ID 不变。
2. **不复用**：实体死亡后 ID 退休；新实体新 ID。绝不把旧 ID 分配给新对象。
3. **不跨图**：ID 只在地图内唯一；跨图查询必须带 `map_id`。
4. **不猜**：未知对象写 `unknown`，不要临时编 ID。
5. **别名分离**：`别名/自然语言名` 放 `aliases`，不替代 ID。
6. **版本化**：BASE 发布时保留旧 ID；删除的对象标记 `retired`，不重新编号。

> 这条来自 dsh-screen-eyes 的教训：ID 复用会让异步 SAM 结果写到新对象上，产生“旧框套新物体”。地图系统同样严禁 ID 复用。

## 1.7 版本、哈希与失效

### 1.7.1 版本层级

| 版本 | 何时变 | 影响 |
|---|---|---|
| `base_version` | BASE 发布 | 清空所有路线/距离场/卡片缓存 |
| `var_version` | VAR 集合变化 | 清空受影响区域的缓存 |
| `dyn_epoch` | DYN 写入/过期 | 只清空与脏区域相交的路线 |
| `schema_version` | schema 升级 | 迁移/拒绝旧数据 |
| `plugin_version` | 插件发布 | 记录日志；不一定要清缓存 |

### 1.7.2 缓存键

```text
route_key = hash(map_id, base_version, var_set_hash, dyn_epoch, from, to, profile, algorithm)
card_key  = hash(map_id, base_version, var_set_hash, dyn_epoch, scope, region)
field_key = hash(map_id, base_version, var_set_hash, goal, profile)
```

### 1.7.3 失效规则

- BASE 变 → 全清。
- VAR 变 → 清受影响区域 + 所有跨该区域的路线。
- DYN 变 → 只清与脏 chunk 相交的路线；或使用 `dyn_epoch` 版本键，让旧缓存自然失效。
- 玩家传送/地图切换 → 清当前会话的 `answerCache`，保留 `routeCache`（按地图键）。
- 配置/权重变 → 清路线缓存，保留 BASE。

## 1.8 查询接口（工具层之前的内部 API）

### 1.8.1 空间查询

| API | 输入 | 输出 | 用途 |
|---|---|---|---|
| `where` | 无/玩家位置 | `{map_id, pos, zone, nearest_poi}` | “我在哪” |
| `near` | `at, radius, kinds` | `[{id, kind, pos, dist, conf}]` | “附近有什么” |
| `zone` | `at` | `{zone_id, polygon, tags}` | “这是哪个区域” |
| `los` | `a, b, blockers` | `{visible, blocker_ids}` | 视线/遮挡 |
| `cover` | `at, threats` | `[{pos, cover_score}]` | 掩体 |
| `reach` | `from, to, constraints` | `{reachable, reason, cost}` | 是否可达 |
| `nearest` | `at, targets, k` | `[{id, dist, path_cost}]` | 最近目标 |
| `interact` | `at, radius, verbs` | `[{hotspot, verb, range, requires}]` | 可交互对象 |
| `jump` | `from, to, abilities` | `{ok, dx, dy, link, reason}` | 横版能否跳/爬/冲 |
| `lane` | `from, to, lane` | `{lane_path, cost, eta}` | 车道/赛道 |
| `search` | `q` | `[{id, kind, score, alias}]` | 自然语言别名/语义搜索 |
| `explain` | `id` | `{source, conf, history, why}` | 可解释/审计 |
| `pack_info` | 无 | `{capabilities, maps, versions, conflicts}` | 后期 MemoryPack 摘要 |

### 1.8.2 路线查询

| API | 输入 | 输出 | 用途 |
|---|---|---|---|
| `route` | `from, to, profile` | `{route_id, landmarks, cost, risk, eta, conf, alt}` | 主路线 |
| `route_named` | `name` | 同上 | 路线宏（`home_shop`） |
| `route_multi` | `from, targets` | `{order, total_cost, legs}` | 多目标收集（TSP/VRP） |
| `route_cross` | `from_map, to_map` | `{portals, legs, total}` | 跨图 |
| `route_platform` | `from_plat, to_plat, abilities` | `{jump_links, cost, risk}` | 横版平台 |
| `route_lane` | `from, to, lane` | `{lane_path, cost}` | 车道/赛道 |
| `interaction_plan` | `target, verbs, inventory` | `{steps, requires}` | 点击式交互序列 |
| `why` | `route_id` | `{cost_breakdown, failures, blockers}` | 可解释路线/失败 |
| `replan` | `route_id, changes` | 新路线 | 动态障碍 |

### 1.8.3 查询的“结论化”规则

- 默认只返回**地标级**路径，不返回逐格坐标。
- 每条结论带 `cost/risk/eta/conf`。
- 未知/过期必须标 `?` 或 `last_known`。
- 不返回“无法判断”的长解释；返回错误码 + 下一步动作。

## 1.9 存储布局

### 1.9.1 目录

```text
~/.dsh/dsh-map/
├─ maps/
│  └─ rpg_m07/
│     ├─ base.json              # BASE 元数据 + 实体 + profile
│     ├─ chunks/                # 64×64 chunk
│     │  ├─ 0_0/walkable.bin
│     │  ├─ 0_0/terrain.rle
│     │  └─ ...
│     ├─ nav_nodes.json
│     ├─ nav_edges.json
│     ├─ jump_links.json        # 横版
│     ├─ hotspots.json          # 点击式/第一人称
│     ├─ lanes.json             # 车道/赛道
│     ├─ poi_dist.bin           # 预计算距离矩阵
│     ├─ var/
│     │  ├─ q12_done.json
│     │  ├─ night.json
│     │  └─ save_slot1.json     # 沙盒 save-scoped chunk diff
│     └─ log/
│        └─ 2026-11-06.jsonl.zst
├─ cache/
│  ├─ route.db                  # SQLite
│  └─ cards.db
├─ sessions/
│  └─ <session_id>/
│     ├─ dyn.db
│     └─ metrics.json
└─ config.json
```

### 1.9.2 为什么 BASE 用 JSON + 二进制，DYN 用 SQLite（已确认：混合存储）

- BASE 是**只读、版本化、可 diff** 的；JSON 便于 review/merge，二进制层（bitboard/RLE）便于快速加载。
- DYN 是**高频写、带 TTL、需要索引**的；SQLite WAL 更合适。
- LOG 是**append-only、可压缩**的；JSONL + zstd 足够，必要时再上 SQLite。
- 沙盒的存档级修改是 **VAR（save-scoped）+ 64×64 chunk diff**；不新增第五层。
- **备选方案**：纯 SQLite / FlatBuffers / 图数据库 / 文档 DB / LMDB 的详细优缺点见 `dsh-map-storage-coordinate-options.md`；本工程选混合，但 Store 接口抽象，未来可替换。

## 1.10 模块关系图（本文核心图）

### 1.10.1 四大模块的读写关系

```mermaid
flowchart LR
  BASE[BASE<br/>只读/版本化] --> MERGE[合并器]
  VAR[VAR<br/>条件覆盖] --> MERGE
  DYN[DYN<br/>TTL 事实] --> MERGE
  MERGE --> SNAP[WorldSnapshot<br/>只读]
  SNAP --> NAV[导航/查询]
  SNAP --> CARD[Map Card]
  NAV --> CARD
  CARD --> TOOL[DSH 工具]
  TOOL --> LLM[AI]
  LLM -->|目标/观测| TOOL
  TOOL -->|写事实| DYN
  BASE --> LOG[LOG]
  VAR --> LOG
  DYN --> LOG
  NAV --> LOG
```

### 1.10.2 依赖矩阵

| 模块 | 读 | 写 | 依赖 | 被谁用 |
|---|---|---|---|---|
| BASE | 无 | BASE | schema | VAR/DYN/MERGE/NAV/CARD |
| VAR | BASE | VAR | BASE | MERGE/NAV/CARD |
| DYN | BASE/VAR/观测 | DYN | BASE/VAR | MERGE/NAV/CARD/LOG |
| LOG | 所有事件 | LOG | 无 | 回放/评估/调试 |
| MERGE | BASE/VAR/DYN | 快照 | 三者 | NAV/CARD |
| NAV | 快照 | 缓存 | MERGE | CARD/TOOL |
| CARD | 快照/NAV | 缓存 | NAV | TOOL |
| TOOL | CARD/NAV | DYN/LOG | CARD/NAV | AI |

### 1.10.3 冲突优先级

```text
BASE (最低)
  ↑ 被 VAR 覆盖（仅显式 override）
  ↑ 被 DYN 覆盖（仅临时事实，且 TTL 有效）
  ↑ 冲突时写 CONFLICT，不静默覆盖
```

**硬规则**：

1. BASE 永不被运行时修改。
2. VAR 只能覆盖 BASE 的显式字段；不能“整图替换”。
3. DYN 不能修改地形；只能改“实体/临时障碍/状态”。
4. 任何冲突都写 `CONFLICT` 记录，带双方来源/置信度/时间。
5. 冲突不阻塞查询；查询返回“主值 + 冲突标记”，让 AI 决定是否复核。

## 1.11 数据流图（从截图到 AI）

```mermaid
sequenceDiagram
  participant U as 用户
  participant S as 截图/导入
  participant F as Map Forge
  participant DB as BASE/VAR/DYN
  participant M as 合并器
  participant N as 导航
  participant T as DSH 工具
  participant AI as AI

  U->>S: 选窗口/导入地图
  S->>F: 帧/文件
  F->>F: 小地图检测/标定/瓦片分类/OCR
  F->>DB: 写 BASE（AI 自动 + 审计；人工可纠正）
  AI->>T: map({op:"status"})
  T->>DB: 读版本
  T-->>AI: 一行状态
  AI->>T: nav({op:"route", from:"P1", to:"P9"})
  T->>M: 取快照
  M->>DB: BASE+VAR+DYN
  M-->>N: WorldSnapshot
  N->>N: A*/HPA*/经验图
  N-->>T: 地标+代价+风险
  T-->>AI: ≤80 token 的路线
  AI->>T: map({op:"update", facts:[...]})
  T->>DB: 写 DYN + LOG
```

## 1.12 三个关键时序

### 1.12.1 冷启动（第一次进游戏）

```text
1. map({op:"status"}) → 未加载
2. map({op:"build", source:"import", path:"maps/rpg_m07/base.json"})
3. 校验 schema/坐标/连通性 → 失败则返回具体行号
4. 建 2D 导航图 → 预计算区域/POI 距离
5. map({op:"card", scope:"brief"}) → ≤200 token
6. nav({op:"route", ...}) → 第一条路线
```

### 1.12.2 常规查询（游戏中）

```text
1. AI 需要决策 → map({op:"near", at:"player", radius:8})
2. 工具读快照 → 返回 top-k
3. AI 选目标 → nav({op:"route", from:"player", to:"P9", profile:"safe"})
4. 工具查缓存 → 命中则 0.5ms；未命中则 A*/HPA*
5. 返回地标路线 → AI 输出动作
```

### 1.12.3 动态更新（敌人移动/障碍出现）

```text
1. 视觉层把观测写 DYN（批量/节流）
2. DYN 版本 +1；脏区域标记
3. 如果路线经过脏区域 → 标记失效
4. 下一次 nav 查询 → D* Lite/局部重算
5. 返回新路线；旧路线保留在 LOG 供回放
```

## 1.13 部署图（DSH 侧）

```text
┌─────────────────────────────── Windows ───────────────────────────────┐
│                                                                       │
│  ┌──────────────┐   截图/文件   ┌───────────────────────────────┐    │
│  │ 游戏窗口      │ ────────────> │ dsh-map 插件（Node）           │    │
│  │ 2D 游戏       │               │  map/nav 工具 + 地图库         │    │
│  └──────────────┘               │  SQLite/JSON + 2D 导航         │    │
│                                 └───────────────┬───────────────┘    │
│                                                 │ DSH tools          │
│                                 ┌───────────────▼───────────────┐    │
│                                 │ DSH Web/Headless profile      │    │
│                                 │  systemPrompt + tokenMeter    │    │
│                                 └───────────────┬───────────────┘    │
│                                                 │ API                │
│                                 ┌───────────────▼───────────────┐    │
│                                 │ DeepSeek API（可选缓存命中）   │    │
│                                 └───────────────────────────────┘    │
└───────────────────────────────────────────────────────────────────────┘
```

**部署要点**：

- 插件是 DSH profile 的一个 bundle；安装脚本把 `dsh-map` 复制到 `~/.dsh/profiles/web/node_modules/dsh-map`，并在 `package.json` 的 `dsh.profile.bundles` 注册。
- 地图数据默认在 `~/.dsh/dsh-map/`；工作区 `maps/` 只作为导入源。
- 不要求游戏窗口和 DSH 在同一进程；截图可以用现有 screen-eyes helper，也可以独立实现（本文不改造 screen-eyes）。
- **设置页**：DSH Web/Desktop 加载 `./client` bundle；设置页通过 `plugins.bundle.config` 注册，读写 Host 配置/Remote；Headless 只提供工具，无 UI。
- **按需下载**：模型/运行时下载到 `~/.dsh/dsh-map/models/`、`downloads/`；下载后本地 VLM 默认开启；可离线导入。
- **不把设置页/大地图数据塞进模型上下文**；设置页是用户 UI，模型只看到工具结果。

## 1.14 2D 视角/地图模型适配矩阵（全量版）

> 这一节回答“所有 2D 游戏怎么共用一套地图系统”。  
> 核心思想：**地图数据（canonical）只有一份；视角/交互是适配器（View/Interaction Adapter）**。

### 1.14.1 适配矩阵

| 视角/类型 | 典型游戏 | canonical | 移动模型 | 关键图层 | 导航 | 交互 |
|---|---|---|---|---|---|---|
| **俯视方格** | RPG Maker、塔防、roguelike | `grid2d` | 4/8 邻接 | walkable/terrain/regions/POI | A*/JPS/HPA* | 邻近/点击 |
| **等距** | 红警2、等距 ARPG | `isometric2d` + `grid2d` | 8 邻接 + 等距变换 | 同上 + 深度排序 | 栅格 A* + 变换 | 邻近/点击 |
| **横版重力** | 平台跳跃、银河城 | `world2d` | 重力/跳跃/冲刺/攀爬 | collision/one_way/ladder/jump_links | 平台图 A* + 跳跃弧线 | 邻近/按键 |
| **2D 沙盒** | Terraria/Starbound | `grid2d` chunked | 4/8 邻接 + 挖掘/建造 | tiles/liquid/damage/chunk diff | 分块 A*/HPA* | 邻近/鼠标 |
| **2D 射击/动作** | 俯视/横版射击 | `world2d`/`grid2d` | 自由/8 向 | collision/cover/LOS | A*/流场 + ORCA | 准星/鼠标 |
| **解谜/交互图** | 点击式冒险、视觉小说 | `graph2d` | 图移动/无移动 | rooms/hotspots/conditions | 图最短路 | 鼠标 hotspot |
| **车道/赛道** | MOBA、塔防、2D 竞速 | `lane2d` | 车道/样条 | lanes/waypoints/spawns | 车道图 + 局部避让 | 技能/点击 |
| **网格第一人称** | 世界树迷宫类 | `grid2d` + `facing` | 格子 + 转向 | walls/doors/events | 格子图 + 转向代价 | 朝向/射线/鼠标 |
| **点击式第一人称** | 视觉小说/point-click | `graph2d` 或 `grid2d` | 无/房间跳转 | hotspots/rooms | 图最短路 | 鼠标 hotspot |

### 1.14.2 View/Interaction Adapter 接口

```ts
interface ViewAdapter {
  id: string;                      // top_down | isometric | side_view | grid_fp | point_click | lane
  project(p: MapPoint): ScreenPoint;
  unproject(s: ScreenPoint): MapPoint;
  facing?: number;                 // 第一人称/横版朝向
  inputMode: 'avatar' | 'mouse' | 'facing' | 'graph';
  interactionMode: 'proximity' | 'raycast' | 'mouse' | 'graph';
}

interface InteractionAdapter {
  pick(target: unknown): InteractionTarget | null;
  canInteract(actor: Actor, target: InteractionTarget): boolean;
  verbs(target: InteractionTarget): string[];   // look/talk/use/take/open/...
  range(target: InteractionTarget): number;
}
```

**规则**：

1. Adapter 只做“显示/输入/交互判定”，不改地图真值。
2. 同一张地图可以挂多个 Adapter（俯视/第一人称共用；点击式叠加 hotspot）。
3. 查询返回 canonical 坐标；Adapter 负责转屏幕/鼠标。
4. 第一人称的“鼠标交互”= 从相机/光标发 2D 射线，命中 `hotspot`/`wall`/`door`；地图仍是 2D 网格。
5. 横版的“跳跃”= 平台图上的 `jump_link`，不是自由飞行；参数来自 AI 试跳/视觉反馈。

> 当前落地（2026-11-12）：`src/view/` 已实现 `top_down` / `isometric` / `hex` / `side_view` / `grid_fp` / `point_click` 六种 `ViewProfile` + `RenderFrame` 投影，`mapforge view` 只读输出 frame/SVG，`preview --view` 用同一 frame 渲染 PNG/SVG。Map Card V2 增加 `VIEW` 元数据与 `view` 覆盖；`mapforge viewer` 生成单文件 HTML viewer（六视图切换、平移缩放、图层开关）。交互查询由 `src/map/interact.ts` + `nav({op:"interact"})` 提供（mouse/graph/proximity/raycast）；投影只影响显示，查询仍返回 canonical 坐标。

### 1.14.3 横版/平台跳跃的地图逻辑

**节点**：

- 平台段（可站立的一段地面）。
- 落点/边缘。
- 梯子两端。
- 单向平台。
- 移动平台（带时间窗口）。
- 交互点/门/存档点。

**边（Jump Link）**：

```json
{
  "from": "P12", "to": "P18",
  "type": "jump|drop|dash|wall_jump|climb|glide|grapple",
  "dx": 3.5, "dy": 2.0,
  "maxJumpHeight": 2.2, "maxJumpDistance": 4.0,
  "duration": 0.55,
  "clearance": 1.0,
  "requires": ["jump"],
  "one_way": true,
  "confidence": 0.92,
  "source": "ai_test"
}
```

**参数**（AI 试跳/视觉反馈记录）：

| 参数 | 含义 | 记录方式 |
|---|---|---|
| `maxJumpHeight` | 最大跳高（tile/px） | AI 试跳，视觉测最高点 |
| `maxJumpDistance` | 最大跳远 | AI 试跳，视觉测落点 |
| `coyoteTime` | 离地宽限 | 试跳/帧差 |
| `jumpBuffer` | 起跳缓冲 | 试跳 |
| `oneWay` | 单向平台 | 地图/视觉 |
| `ladderSpeed` | 爬梯速度 | 试跳/计时 |
| `movingPlatform` | 移动平台周期 | 视觉/时间序列 |
| `requires` | 能力要求（二段跳/冲刺/钩爪） | 角色能力/视觉 |

**寻路**：

- 平台图 A*：边代价 = 时间 + 风险 + 能力消耗。
- 不能只按“水平距离”判断可跳；必须满足 `dx/dy/clearance/requires`。
- 移动平台用时间窗图；错过窗口要等待。
- 不可达时返回 `NO_JUMP` + 缺的能力/距离。

### 1.14.4 网格第一人称/点击式第一人称

**网格第一人称**：

- 地图 = `grid2d`；角色 = `(cell, facing)`；移动 = 前进/后退/转向。
- 墙/门/事件 = 格子边/格子属性。
- 交互 = 从角色朝向发 2D 射线，命中门/事件/NPC。
- 寻路 = 格子图 A*；转向代价可配置。
- 地图规整，最适合自动提取/人工标注。
- 这里的“2D 射线”只用于交互命中判定，不是 Wolfenstein 式伪 3D 渲染；不做射线投射视角。

**点击式第一人称**：

- 地图 = `graph2d`（房间/场景节点）或 `grid2d` + hotspot。
- 交互 = 鼠标点击 hotspot；`look/talk/use/take/open` 动词。
- 导航 = 图最短路/房间跳转；不需要逐格移动。
- 关键数据：hotspot 的屏幕多边形/矩形、动词、条件、结果。

### 1.14.5 2D 沙盒

- 地图 = `grid2d` chunked（默认 64×64）。
- 图层：背景/前景/墙/液体/伤害/可破坏。
- 永久修改 → VAR（`scope:"save"`，chunk diff）。
- 瞬时流体/掉落物 → DYN（TTL）。
- 导航：分块 A*/HPA*；脏 chunk 只重算受影响区域。
- 交互：挖掘/放置/使用；需要 `hardness/tool/drop` 参数。

### 1.14.6 解谜/点击式交互图

- 地图 = `graph2d`：房间/场景节点 + hotspot + 条件边。
- 边：`walkTo` / `use` / `talk` / `open` / `combine` / `trigger`。
- 条件：物品/flag/任务/时间。
- 导航：图最短路 + 交互序列；可叠加 `grid2d` 做走位。
- 输出：`INTERACT` 段（可交互对象/动词/条件），不是纯坐标。

### 1.14.7 车道/赛道

- 地图 = `lane2d`：lane + waypoint + 宽度 + 方向 + 连接。
- 导航：车道图最短路/波次路径；局部 ORCA 避让。
- 交互：技能/建造/攻击；地图只提供位置/朝向/距离。
- 适合 MOBA/塔防/2D 竞速；不强行用栅格 A*。

### 1.14.8 适配器测试（每类视角）

| 测试 | 通过标准 |
|---|---|
| 坐标 round-trip | project→unproject 误差 ≤1 tile/2px |
| 交互命中 | 鼠标/朝向命中 hotspot/wall 100% |
| 跨视角共用 | 同一地图俯视/第一人称查询结果一致 |
| 跳跃链接 | 100% 满足 dx/dy/clearance/requires |
| 沙盒 chunk | 修改 1 tile 只重算 1 chunk |
| 点击式图 | 100% 条件边正确；无死锁 |
| 车道 | 100% 到达；不穿墙/不出界 |

---

## 1.15 外部适配器：screen-eyes 捕获 + 反射层输入

> 用户已确认：**截图复用 screen-eyes；键鼠输入由外部反射层提供；地图插件不重复实现这两块。**

### 1.15.1 CaptureAdapter（截图）

```ts
interface CaptureAdapter {
  id: 'screen-eyes' | 'import';
  latestFrame(opts?: { windowId?: string }): Promise<{
    pngPath: string; width: number; height: number; t: number;
  } | null>;
  onFrame(cb: (frame: Frame) => void): () => void;
  status(): { ok: boolean; reason?: string };
}
```

**ScreenEyesAdapter**：

- 复用 `dsh-screen-eyes` 的 helper/运行目录；不复制捕获代码。
- 取帧方式（按 screen-eyes 当前能力选一）：
  - 读取 `~/.dsh/screen-eyes/runs/<timestamp>/` 的最新 `current.png`；
  - 或通过 screen-eyes helper IPC 请求一帧；
  - 或让 screen-eyes 暴露 `latest frame` 服务（最小改动，需双方确认）。
- 需要 screen-eyes 保持最新帧可读（`keep_images_on` 或内存 latest）；否则地图插件只能用导入模式。
- 不修改 screen-eyes 的跟踪/语义/提示词；只取图。

**ImportAdapter**：

- 文件/截图/剪贴板导入；无 screen-eyes 时仍可用。
- 用于人工导入、离线建图、测试夹具。

**失败降级**：

- 无 screen-eyes → `CAPTURE_UNAVAILABLE`；手动导入仍可用；AI 自动提取暂停。
- 窗口最小化/黑帧 → 跳过；不要拿黑图建图。

### 1.15.2 ReflexAdapter（输入/试跳）

```ts
interface ReflexAdapter {
  id: 'reflex';
  status(): { ok: boolean; reason?: string };
  execute(action: {
    kind: 'key' | 'mouse' | 'wait' | 'jump_test' | 'interact_test';
    keys?: string[]; durationMs?: number; at?: [number, number];
    timeoutMs?: number;
  }): Promise<{ ok: boolean; result?: unknown; reason?: string }>;
  // 后期 MemoryPack：反射模块提供，地图插件只存 opaque
  listMemories?(): Promise<Array<{
    id: string; version: number; kind: string; status: string;
    payload: unknown; trace?: unknown;
  }>>;
  importMemories?(items: unknown[]): Promise<{ ok: boolean; reason?: string }>;
}
```

**规则**：

- 地图插件**只规划/记录/校验**；真正按键由外部反射层执行。
- 试跳/交互测试**始终允许**，但只在单机/离线环境；外部层负责安全区/限速/超时。
- 无反射层 → `INPUT_UNAVAILABLE`；AI 自动试跳/交互暂停；手动导入/路线查询仍可用。
- 所有测试写 LOG `ai_test`；结果带 `source/reflex`、`conf`、`timestamp`。

### 1.15.3 适配器测试

| 测试 | 通过标准 |
|---|---|
| screen-eyes 可用 | 取帧 ≤200ms；尺寸/时间戳正确 |
| screen-eyes 缺失 | 返回 `CAPTURE_UNAVAILABLE`；手动导入可用 |
| 黑帧/最小化 | 跳过；0 写入 BASE |
| 反射层可用 | 试跳/交互 100% 执行/回读 |
| 反射层缺失 | 返回 `INPUT_UNAVAILABLE`；不崩溃 |
| 安全 | 只单机/离线；限速/超时生效 |

---

## 1.16 MemoryPack（后期实现；本期只定标准）

> **后期目标**：地图记忆、反射记忆、视觉像素记忆、AI 适配记忆等全部可打包；在其他 Windows + DSH + 插件上直接读取并被 AI 使用；训练成果可分享。  
> **本期不做**：完整的 `pack_export/pack_import` UI/CLI、签名工具、跨机迁移工具。  
> **本期要做**：所有记忆带统一元数据/接口/路径/哈希/版本，保证后期能直接打包；不允许“以后打不了包”的设计。

### 1.16.1 记忆类型（全部进包）

| 类型 | 内容 | 是否跨机可用 | 备注 |
|---|---|---|---|
| **地图记忆** | BASE/VAR/chunks/nav/POI/regions/jump_links/hotspots/lanes/aliases | 是 | 核心 |
| **校准记忆** | 多套 `game_signature + 分辨率 + DPI + 窗口类` 的 calibration | 是（自动选） | 新机可能需重校准 |
| **经验记忆** | Experience Graph、命名路线、RouteCase、代价权重 | 是 | 核心 |
| **反射记忆** | 反射脚本/触发器/条件/动作/参数/状态/执行轨迹/暂停/删除历史 | 是（依赖反射模块） | 脚本格式由反射模块定义；地图插件存 opaque + manifest |
| **视觉像素记忆** | 原型/嵌入/外观描述/OCR 修正/场景签名/参考 patch | 是 | 可选截图单独目录 |
| **AI 适配记忆** | 策略参数/阈值/提示词变体/工具使用轨迹/实验结果/偏好 | 是 | 核心 |
| **会话记忆** | DYN 快照/LOG/截图 | 是（默认全量；分享包可排除） | 隐私/体积 |
| **模型记忆** | LoRA/嵌入权重（`models/`） | 是（需基座模型/许可证） | 单独目录；默认全量包含 |

### 1.16.2 包结构

```text
dsh-map-pack/
├─ manifest.json
├─ maps/<map_id>/{base.json,chunks,nav,var,...}
├─ profiles/
├─ calibrations/
├─ experience/
├─ reflex/
├─ visual/
├─ adaptation/
├─ dyn/
├─ logs/
├─ screenshots/
├─ models/
├─ tests/
├─ docs/{README.md,MAP_CARD.md,TOOLS.md,EXAMPLES.md}
├─ LICENSE
├─ NOTICE
└─ SIGNATURE
```

### 1.16.3 `manifest.json`

```json
{
  "pack_id": "mp_20261106_001",
  "pack_version": 1,
  "schema_version": "dsh-map/1",
  "plugin_version": "2.0.0",
  "created_at": "2026-11-06T12:00:00Z",
  "source": {
    "machine": "win11-4060",
    "os": "Windows 11",
    "dsh": "2.x",
    "game": "rpg_m07"
  },
  "profile": "full",
  "capabilities": ["map","experience","reflex","visual","adaptation","models"],
  "files": [
    { "path": "maps/rpg_m07/base.json", "sha256": "...", "bytes": 1234 }
  ],
  "dependencies": {
    "dsh": ">=2.0",
    "plugins": ["dsh-screen-eyes", "reflex-module"],
    "base_models": ["qwen3-vl-4b"]
  },
  "compatibility": {
    "min_plugin": "2.0.0",
    "max_plugin": null,
    "schema_migrations": ["1->2"]
  },
  "privacy": {
    "screenshots": true,
    "logs": true,
    "dyn": true,
    "redacted": []
  },
  "signature": {
    "alg": "ed25519",
    "key_id": "author-01",
    "sig": "..."
  }
}
```

### 1.16.4 三种包配置

| 配置 | 包含 | 用途 |
|---|---|---|
| **full** | 全部（含 DYN/日志/截图/模型） | 本机备份/迁移/训练成果完整分享 |
| **share** | 地图/校准/经验/反射/视觉/适配/测试；排除截图/DYN/日志/模型 | 开源分享/隐私 |
| **minimal** | BASE/VAR/POI/校准/别名 | 只分享地图 |

> 用户选择“全量包默认包含；分享包可排除”；默认 `full`，但导出前显示体积/隐私提示。

### 1.16.5 导出/导入（后期实现；本期只留 op 名称）

> 本期只在工具 schema 里保留 `pack_export/pack_import/pack_verify/pack_info` 的名称和返回形状；不实现真实打包/导入 UI。  
> 但 BASE/VAR/DYN/LOG/反射/视觉/适配的字段必须满足下面的标准，后期直接接。

**导出**：

```js
map({ op: "pack_export", profile: "full", out: "D:/packs/mp_001.zip" })
```

**导入（先预览）**：

```js
map({ op: "pack_import", path: "D:/packs/mp_001.zip", dryRun: true })
// 返回：新增/冲突/体积/版本/签名/隐私
map({ op: "pack_import", path: "...", merge: "preview" })
// 冲突逐项选 merge/replace/keep-both/skip；校验后自动加载
```

**CLI**：

```powershell
node tools/mapforge.js pack export --profile full --out D:/packs/mp_001.zip
node tools/mapforge.js pack verify D:/packs/mp_001.zip
node tools/mapforge.js pack import D:/packs/mp_001.zip --dry-run
node tools/mapforge.js pack import D:/packs/mp_001.zip --merge auto
```

### 1.16.6 跨机可移植规则

1. **不使用绝对路径**：包内路径相对 `pack://`；导入时映射到 `~/.dsh/dsh-map/`。
2. **不依赖窗口 ID**：用 `game_signature`（进程名/窗口类/标题正则/分辨率/DPI/aspect）。
3. **多套校准**：按签名自动选；失败提示重校准，不硬用。
4. **大小写/长路径/UTF-8**：Windows 大小写不敏感；支持长路径；统一 UTF-8。
5. **去重**：按文件 SHA256/地图 hash 去重；同一 BASE 不重复导入。
6. **版本化**：BASE 版本不可变；pack 记录 `schema_version/plugin_version`。
7. **迁移**：旧 schema 自动迁移；失败只读挂载 + 警告。
8. **冲突**：预览后选 merge/replace/keep-both/skip；默认不静默覆盖本地训练成果。
9. **安全**：SHA256 必校验；可选 Ed25519 签名；导入前备份；失败回滚。
10. **隐私**：full 默认包含；share 可排除截图/DYN/日志；导出前列出体积/敏感项。

### 1.16.7 AI 友好要求（全部）

- **自描述**：包内 `README/MAP_CARD/TOOLS/EXAMPLES` + `manifest.capabilities`；AI 导入后先读摘要。
- **稳定 ID/别名**：POI/路线/hotspot 的 ID 永不复用；别名/语义索引支持“铁匠铺/商店”。
- **统一工具**：`map`/`nav` 两个工具；新增 `pack_export/import/verify/info`、`search`、`explain` op。
- **可解释**：`nav({op:"why", route_id})` 返回代价分解/失败原因；`map({op:"explain", id})` 返回来源/置信度。
- **紧凑摘要**：`pack_info` 只返回能力/地图数/版本/冲突，不返回完整 manifest。
- **训练可复现**：`tests/` 存测试计划/结果；策略/反射脚本带版本/来源/证据。

### 1.16.8 训练/反射调整回路

```text
1. 观察：screen-eyes 帧/事件。
2. 提议：外部大模型生成/修改反射脚本或参数。
3. 执行：反射模块自动触发脚本；地图插件只提供空间查询/记录。
4. 评估：成功率/延迟/回归/token（附加）。
5. 记忆：写 reflex/visual/adaptation/experience；版本化。
6. 打包：MemoryPack；分享/跨机复用。
7. 导入：预览/合并/自动加载；在新机器继续训练。
```

**规则**：

- 反射脚本格式由反射模块定义；地图插件用 `ReflexAdapter` 读取/写入/暂停/删除（opaque payload）。
- 每次改动可回滚；A/B 对比；只保留更优策略。
- 训练成果必须可解释/可复现；不要只存“黑盒权重”。

### 1.16.9 MemoryProvider 接口（本期就要统一）

> 后期打包不靠“临时扫目录”，而靠每个记忆模块实现同一个 Provider 接口。本期先把接口定下来，后期直接接。

```ts
interface MemoryProvider {
  id: 'map' | 'experience' | 'reflex' | 'visual' | 'adaptation' | 'session' | 'models';
  capabilities(): string[];
  stats(): { items: number; bytes: number; version: string };
  // 导出：返回可序列化条目 + 相对路径 + 哈希 + 元数据
  exportMemory(opts: { profile: 'full'|'share'|'minimal'; since?: number }): Promise<MemoryChunk[]>;
  // 导入：预览/合并；返回冲突，不直接覆盖
  importMemory(chunks: MemoryChunk[], opts: { dryRun: boolean; merge: 'merge'|'replace'|'keep-both'|'skip' }): Promise<ImportPreview>;
  // 可选：AI 可读的摘要
  describe?(): Promise<string>;
}

interface MemoryChunk {
  provider: string;
  schema: string;          // 例如 dsh-map/base@1
  version: number;
  path: string;            // pack:// 相对路径
  sha256: string;
  bytes: number;
  meta: { source: string; created_at: string; game_signature?: string; portable: boolean };
  payload: unknown;        // JSON 或二进制引用
}
```

**硬规则**：

1. 每个 Provider 的 `schema/version` 必须稳定；变更走迁移。
2. `path` 必须相对/`pack://`；禁止绝对盘符/用户名。
3. 每个 chunk 必须有 `sha256/bytes/source/created_at/portable`。
4. `importMemory(dryRun:true)` 只返回预览，不写盘。
5. Provider 不直接覆盖本地；冲突交给合并器。
6. 反射脚本/模型权重用 `payload` 引用/opaque，地图插件不解析内部格式。

### 1.16.10 MemoryPack 后期验收（不在当前门禁）

| 测试 | 通过标准 |
|---|---|
| 导出→导入（干净 profile） | 所有记忆计数/hash 一致；AI 可查询 |
| 跨分辨率校准 | 自动选对；失败提示重校准 |
| schema 迁移 | 旧包可导入；0 数据丢失 |
| 冲突合并 | dry-run 准确；merge/replace/keep-both/skip 正确 |
| 签名 | 篡改 100% 检出；未签名警告 |
| 隐私 | share 包 0 截图/DYN/日志 |
| 大包 | 1GB 包导入 ≤2min；内存 ≤500MB |
| 自动加载 | 校验后可用；失败回滚 |
| 模型包 | 基座/许可证匹配；缺失时只读地图 |
| 训练复现 | 反射/策略/测试证据完整；可复现 |

---

## 1.17 AI 友好设计（全部要求）

> 用户要求“尽可能对 AI 友好”。下面是硬标准，不是口号；评审按此打分。

### 1.17.1 AI 看到的 vs 不看到的

| AI 看到 | AI 不看 |
|---|---|
| 稳定 ID、canonical 坐标、地标、代价、风险、置信度 | 全图/逐格坐标/几何多边形 |
| Map Card（固定 section） | 原始 SQLite/JSON 大对象 |
| 路线/失败原因（`why`） | 算法内部堆/队列/日志 |
| 别名/语义搜索结果 | 屏幕像素/截图（除非冷启动） |
| 包能力摘要（`pack_info`，后期） | 完整 manifest/文件列表 |
| 反射脚本的 id/接口/状态/摘要（需要时完整源码） | 无关脚本/原始 trace/全量训练日志（摘要即可） |
| 测试/评估结论 | 训练过程全量原始数据 |

### 1.17.2 硬标准

1. **统一工具**：`map`/`nav` 两个工具；op 明确；返回 `text/meta`。
2. **稳定 ID**：永不复用；跨版本保留；别名单独存。
3. **canonical 坐标**：AI 只面对一种坐标；Adapter 负责转换。
4. **结论化**：默认地标+代价+风险；完整路径进 `meta`。
5. **可解释**：`nav({op:"why"})` 给代价分解/失败原因；`map({op:"explain"})` 给来源/历史。
6. **自然语言**：`search(q)` 支持“铁匠铺/商店/矿”等别名；不要求 AI 背 ID。
7. **自描述**：Map Card 固定 section；包内 README/MAP_CARD/TOOLS/EXAMPLES；AI 可先读摘要。
8. **可缓存**：静态前缀在前；工具 schema 稳定；不动态改工具集。
9. **可审计**：AI 写入带 source/conf/version；可回滚；BASE completed 冻结。
10. **可移植**：无绝对路径；calibration 多套；game_signature；后期 MemoryPack 直接打包。
11. **失败可行动**：错误码 + 下一步；不返回“不知道”长文。
12. **训练可复现**：反射/策略/测试证据带版本；A/B 可重跑（后期）。

### 1.17.3 AI 友好的 Map Card

- 固定 section：SPAWN → SLOT → RESOURCE → ROUTE → CHOKE → POI → EVENT → RULE → NOTE。
- 一行一实体；ID 开头；显式单位；未知 `?`；只给结论。
- 超 20 条 → top-k + “more via near”。
- 不写几何/屏幕坐标/长解释。

### 1.17.4 AI 友好的错误

```text
E MAP_NOT_LOADED: no base for rpg_m07. Next: map({op:"import", path:"..."})
E NO_JUMP: gap 5.2 > max 4.0 or missing "dash". Next: nav({op:"near", kinds:["ability"]})
E LOCKED: door H12 needs key_brass. Next: map({op:"search", q:"key_brass"})
```

### 1.17.5 AI 友好的训练（后期）

- 反射脚本/策略/测试都带 `id/version/source/evidence`。
- AI 可 `list/get/create/update/pause/resume/delete/test/trace`（反射模块提供）。
- 地图插件只提供空间查询/记忆/证据；不执行脚本。
- 训练结果可打包；导入后可继续训练。

---

# 2. 各模块的逻辑关系

> 这一章回答三个问题：**谁依赖谁？谁改谁？坏了会怎样？**  
> 新人先把本章的图和表看懂，再去看第 3 章的施工步骤。

## 2.1 全局依赖图（含运行时）

```mermaid
flowchart TB
  subgraph DATA[数据模块]
    BASE[BASE]
    VAR[VAR]
    DYN[DYN]
    LOG[LOG]
  end

  subgraph CORE[核心服务]
    STORE[Store]
    MERGE[Merge]
    SNAP[Snapshot]
    NAV[Nav]
    QUERY[Query]
    CARD[Card]
  end

  subgraph IO[输入输出]
    IMPORT[Import/Forge]
    CAP[CaptureAdapter<br/>screen-eyes]
    REF[ReflexAdapter<br/>外部反射层]
    PROFILE[Map Profile]
    VISION[Vision Adapter]
    TOOL[DSH Tools]
    PROMPT[Prompt]
  end

  IMPORT --> BASE
  CAP --> VISION
  REF --> VISION
  PROFILE --> NAV
  PROFILE --> CARD
  VISION --> DYN
  BASE --> STORE
  VAR --> STORE
  DYN --> STORE
  STORE --> MERGE
  MERGE --> SNAP
  SNAP --> NAV
  SNAP --> CARD
  NAV --> QUERY
  QUERY --> CARD
  CARD --> TOOL
  PROMPT --> TOOL
  TOOL -->|观测| DYN
  TOOL -->|事件| LOG
  BASE --> LOG
  VAR --> LOG
  NAV --> LOG
```

**关键点**：

- **Store 是唯一写入口**；任何模块不得直接改 BASE/VAR/DYN 文件。
- **Merge 只读**；它把三层合成一份快照，不写回。
- **Nav 只读快照**；它只写缓存，不写地图数据。
- **Card 只读快照/查询结果**；它只写卡片缓存。
- **Tool 是唯一对 AI 的出口**；它不直接读文件，只调 Card/Query/Store。

## 2.2 四大模块之间的读写关系

### 2.2.1 读关系

| 读方 | BASE | VAR | DYN | LOG |
|---|---|---|---|---|
| BASE | — | 否 | 否 | 否 |
| VAR | 是（只读） | — | 否 | 否 |
| DYN | 是（只读） | 是（只读） | — | 否 |
| LOG | 是（事件） | 是（事件） | 是（事件） | — |
| Merge | 是 | 是 | 是 | 否 |
| Nav | 通过快照 | 通过快照 | 通过快照 | 否 |
| Card | 通过快照 | 通过快照 | 通过快照 | 否 |
| Tool | 通过 Card/Nav | 通过 Card/Nav | 通过 Card/Nav | 否 |

### 2.2.2 写关系

| 写方 | BASE | VAR | DYN | LOG |
|---|---|---|---|---|
| Import/Forge | 是（draft） | 是（唯一） | 否 | 是（事件） |
| AI 学习器 | 是（仅 draft） | 是（随时） | 是 | 是（事件） |
| Vision Adapter | 否 | 否 | 是 | 是（事件） |
| Tool（AI 观测） | 否 | 否 | 是（受闸门） | 是（事件） |
| Merge | 否 | 否 | 否 | 否 |
| Nav | 否 | 否 | 否 | 是（性能事件，可选） |
| Card | 否 | 否 | 否 | 否 |

**硬规则**：

1. **BASE 只能由 Import/Forge/AI 学习器写**，且必须经过 schema 校验 + 审计记录；AI 只能写 `draft`，`completed` 后冻结；人工可主动纠正/回滚。
2. **VAR 可由 Import/Forge/AI 学习器随时写/改写**，且必须绑定激活条件；BASE 冻结后的修正走 VAR。
3. **DYN 只能由 Vision Adapter / Tool 写**，且必须过四道闸。
4. **LOG 只能追加**，不能修改/删除（压缩除外，压缩也要保留摘要）。
5. **Nav/Card 不得写地图数据**；它们只能写缓存。

## 2.3 与导航、表达、工具的关系

### 2.3.1 导航层（Nav）

**输入**：`WorldSnapshot`（BASE+VAR+DYN 合并后的只读视图）。

**输出**：

- `route`：地标序列 + 代价 + 风险 + ETA + 备选。
- `reach`：是否可达 + 原因。
- `nearest`：top-k 目标 + 距离。
- `los/cover/zone`：2D 空间查询。

**不负责**：

- 不判断“该不该去”（AI 的事）。
- 不读截图（感知层的事）。
- 不改 DYN（只读快照）。

### 2.3.2 表达层（Card）

**输入**：快照 + 查询结果 + 任务上下文。

**输出**：

- `card.brief`：≤120 token。
- `card.full`：≤300 token。
- `card.region`：单区域 ≤100 token。
- `delta`：只列变化，≤80 token。
- `route_text`：≤80 token。

**不负责**：

- 不做路径计算（Nav 的事）。
- 不做语义识别（感知/原型库的事）。
- 不做自然语言长解释（Prompt 的事）。

### 2.3.3 工具层（DSH Tools）

**输入**：AI 的 `map`/`nav` 调用。

**输出**：`{ text, meta }`；`text` 给模型看，`meta` 给程序/UI 看。

**不负责**：

- 不直接读 BASE 文件（走 Store/Query）。
- 不做长时间计算（走 worker）。
- 不把全图塞进 `text`（只给结论）。

### 2.3.4 视角/交互适配层（View/Interaction Adapter）

**输入**：canonical 地图 + 当前视角 + 输入（角色位置/朝向/鼠标/图节点）。

**输出**：

- 屏幕坐标/鼠标命中。
- 可交互 hotspot + 动词 + 条件。
- 横版 jump link 可用性。
- 第一人称射线命中。

**不负责**：

- 不改地图真值。
- 不替代导航/查询。
- 不做 3D/深度。

**关系**：

- 俯视/等距/第一人称/点击式共用同一张 canonical 地图。
- 侧视/横版用 `world2d` + 重力/跳跃；与俯视共享 BASE/VAR/DYN/LOG 结构。
- 同一地图可挂多个 Adapter；查询结果始终是 canonical，Adapter 只做显示/输入转换。

## 2.4 生命周期

### 2.4.1 地图生命周期

```text
创建（import/forge）
  → 校验（schema/坐标/连通性）
  → 发布（version+1, hash）
  → 加载（快照）
  → 使用（查询/导航）
  → 更新（VAR 激活/DYN 写入）
  → 归档（旧版本保留，可回滚）
```

### 2.4.2 会话生命周期

```text
DSH session start
  → 插件 apply()
  → 注册 map/nav 工具 + 微契约
  → 打开 Store（只读 BASE，创建/打开 DYN）
  → 首次查询（status/card）
  → 游戏中查询/更新
  → session end
  → flush DYN/LOG
  → 关闭 DB
```

### 2.4.3 对局生命周期

```text
match start → dyn.db 新建（scope=match）
  → 观测写入
  → TTL 过期
  → match end → 快照/摘要写 LOG → dyn.db 归档或删除
```

### 2.4.4 缓存生命周期

```text
请求 → 查缓存 → 命中返回
  → 未命中 → 计算 → 写缓存 → 返回
  → 版本变化 → 失效
  → 容量满 → 按 LRU/TinyLFU 淘汰
```

## 2.5 冲突与优先级

### 2.5.1 冲突类型

| 类型 | 例子 | 处理 |
|---|---|---|
| **BASE vs VAR** | BASE 说桥通，VAR 说桥断 | VAR 显式覆盖；写 `CONFLICT` 记录 |
| **VAR vs DYN** | VAR 说门开，DYN 说门被临时堵 | DYN 临时覆盖；TTL 到期恢复 VAR |
| **视觉 vs 预录入** | 视觉说敌人在 (72,40)，BASE 说那里是墙 | 视觉写 DYN + `conf`；不覆盖 BASE；标记 `suspect` |
| **旧记忆 vs 新观测** | 上次敌人 (70,40)，这次 (72,40) | 新观测优先；旧值进 LOG；保留轨迹 |
| **多来源同时写** | 视觉 + 手工标记 | `source` 优先级：manual > import > vision > inferred；同源用 `conf` |

### 2.5.2 冲突记录

```json
{
  "type": "conflict",
  "map_id": "rpg_m07",
  "entity_id": "E12",
  "field": "pos",
  "values": [
    { "value": [72,40], "source": "vision", "conf": 0.7, "as_of": 812.0 },
    { "value": [70,40], "source": "prior", "conf": 0.5, "as_of": 800.0 }
  ],
  "resolution": "prefer_newer",
  "resolved": [72,40],
  "note": "vision newer; keep conflict for review"
}
```

### 2.5.3 冲突展示

- Map Card 用 `!` 标记冲突：`E12 (72,40)! conf .7`。
- 工具返回 `conflict: true`；AI 可以选择“复核/忽略”。
- 不因为冲突阻塞路线；路线用“主值”，备选用“另一值”。

## 2.6 失败传播与降级

### 2.6.1 失败链

```text
截图失败 → 视觉 adapter 无观测 → DYN 不变 → 地图仍可用（旧数据 + last_known）
BASE 损坏 → 加载失败 → 工具返回 MAP_INVALID → AI 要求修复/重导入
坐标校准失败 → 地图不可用 → 返回 CALIBRATION_FAILED
导航图不连通 → route 返回 NO_PATH → AI 换目标/要求修图
缓存损坏 → 删除缓存 → 重算（不影响正确性）
DB 锁超时 → 重试 1 次 → 仍失败则返回 STORE_BUSY
token 参考值超出 → 记录/可选软提醒 → 不降级、不截断（精度优先）
```

### 2.6.2 降级级别

| 级别 | 触发 | 行为 |
|---|---|---|
| **G0 正常** | 全部健康 | 全功能 |
| **G1 轻度** | 视觉缺失/缓存 miss | 用 last_known/重算，卡加 `?` |
| **G2 中度** | BASE 可读但导航慢 | 只返回缓存路线/最近 POI |
| **G3 重度** | BASE 不可读/校准失败 | 只返回错误码 + 修复建议 |
| **G4 禁用** | 用户显式关闭/卸载 | 工具返回 `DISABLED`；不调用模型 |

### 2.6.3 失败不阻塞

- 地图失败不应让整个 DSH turn 失败；工具返回结构化错误，模型可以继续用视觉。
- 错误信息 ≤1 行；不要在 `text` 里写 stack trace。
- 详细错误写 LOG/`meta.error`，供调试。

## 2.7 并发与一致性

### 2.7.1 单写者模型

- **BASE/VAR**：离线构建，单写者；发布后只读。
- **DYN**：单写者队列（Store 内部）；所有写入串行化，批量提交。
- **LOG**：append-only，单写者；写入失败不影响查询。
- **缓存**：多读单写；用锁/原子操作。

### 2.7.2 快照隔离

- 每次查询取一个 `snapshot_id`；查询期间 BASE/VAR/DYN 不变。
- 写入产生新 `dyn_epoch`；旧快照仍可读（直到释放）。
- 不在查询中途“边读边改”。

### 2.7.3 乐观并发

- DYN 记录带 `version`；写入时 `WHERE version = ?`；冲突则重读/合并。
- 批量写入用事务；失败回滚。
- 不允许“最后写入者静默覆盖”；必须记录冲突。

### 2.7.4 锁顺序

```text
Store 锁 → DYN 表锁 → LOG 队列锁
```

- 任何代码不得反向获取。
- 锁等待超时 5s；超时返回 `STORE_BUSY`。
- 不在持锁时做 A*/OCR/网络请求。

## 2.8 典型场景走查

### 2.8.1 场景 A：第一次进游戏（冷启动）

1. AI 调 `map({op:"status"})`；返回 `{loaded:false}`。
2. AI 调 `map({op:"build", source:"import", path:"..."})`。
3. Forge 校验：schema、坐标、连通性、重复 ID、缺失 POI。
4. 生成 2D 导航图：栅格邻接、区域、POI 距离、传送图。
5. 发布 BASE（version=1）；写 LOG `map_load`。
6. AI 调 `map({op:"card", scope:"brief"})`；拿到 ≤200 token 的地图卡。
7. AI 调 `nav({op:"route", from:"S1", to:"P1"})`；拿到第一条路线。

**失败处理**：

- schema 错 → 返回第一个错误行 + 修复建议。
- 不连通 → 返回 `NO_PATH` + 断开的区域 ID；不要“硬修”。

### 2.8.2 场景 B：敌人出现/移动

1. 视觉层检测到 `E12`，写 DYN：`pos/conf/ttl/source=vision`。
2. DYN 版本 +1；标记 `zone=R4` 为脏。
3. 如果当前路线经过 `R4`，标记路线失效。
4. 下一次 `nav` 查询：D* Lite 局部重算，或 A* 重算。
5. 返回新路线；Map Card 的 `E12` 行更新；旧位置进 LOG。

**注意**：

- 敌人只是“last_known”时，不能把它当“现在”挡路；路线用“风险”而不是“硬障碍”。
- 如果敌人位置在墙上（视觉误判），写 `suspect`，不覆盖 BASE。

### 2.8.3 场景 C：任务完成（VAR 激活）

1. 任务 Q12 完成；Forge/工具激活 `v_quest_q12_done`。
2. VAR 覆盖：桥 `wall → floor`；新增 POI `P9`；传送点 `X2` 启用。
3. 合并器生成新快照；`var_version+1`。
4. 所有跨桥路线缓存失效；下次查询重算。
5. Map Card 显示 `Q12 done`；`ROUTE` 段更新。
6. 写 LOG `var_activate`。

**注意**：

- VAR 不是“第二张地图”；它只是覆盖补丁。
- 永久变化不要写 DYN；否则 DYN 会膨胀、重启丢失。

### 2.8.4 场景 D：跨地图

1. `nav({op:"route_cross", from:"rpg_m07:P1", to:"rpg_m12:P9"})`。
2. 传送图 Dijkstra：找到 `m07:X2 → m12:X1`。
3. 每张图内 A*：`P1→X2`、`X1→P9`。
4. 合并：`P1 → X2 → X1 → P9`；总代价/风险/ETA。
5. 返回地标级结果；完整折线在 `meta.legs`。

**注意**：

- 跨图查询必须显式带 `map_id`；不允许“同名 POI”自动匹配。
- 传送图边带 `cost/req/one_way/conf`；未满足条件返回 `UNREACHABLE`。

### 2.8.5 场景 E：地图切换/分辨率变化

1. 检测到窗口分辨率变化；校准失效。
2. 工具返回 `CALIBRATION_STALE`；地图仍可查询，但坐标带 `?`。
3. 运行校准向导：选 4 点 → 计算 → 5 点验证 → 保存。
4. `coord.calibration` 更新；`base_version+1`（如果影响地图数据）。
5. 清空坐标相关缓存；重新查询。

### 2.8.6 场景 F：数据冲突

1. 视觉说 `E12 @ (72,40)`；旧记忆说 `(70,40)`。
2. Store 写 DYN：新值 + `conf`；旧值进 LOG；写 `CONFLICT`。
3. Card 显示 `E12 (72,40)!`；`meta.conflict=true`。
4. AI 选择“复核”：调 `map({op:"verify", id:"E12"})`；工具返回两值 + 来源。
5. AI 确认后调 `map({op:"mark", id:"E12", pos:[72,40], source:"manual"})`；冲突关闭。

### 2.8.7 场景 G：横版跳跃

1. 地图插件选安全平台，生成 test plan（短按/长按/方向）。
2. 外部反射层执行试跳（ReflexAdapter）；地图插件不直接发键鼠。
3. screen-eyes 捕获；视觉/几何测起跳点/最高点/落点/撞顶/落地。
4. 地图插件记录 `maxJumpHeight/maxJumpDistance/duration/clearance`；写 `jump_links` 候选 + LOG `ai_test`；多次采样取中位数。
5. `nav({op:"route_platform", from, to, abilities})` 查平台图。
6. 不可达 → `NO_JUMP` + 缺的能力/距离/高度。
7. 人工可主动纠正参数；AI 继续用新参数。

### 2.8.8 场景 H：第一人称/点击式交互

1. 第一人称：状态 `(cell, facing)`；从朝向发 2D 射线，命中 door/event/hotspot。
2. 点击式：地图 `graph2d`/`grid2d` + hotspot；鼠标点击命中。
3. `map({op:"interact", at, verbs})` 返回 hotspot/动词/条件。
4. 条件不满足 → `LOCKED` + 缺什么（物品/flag/任务）。
5. 交互结果写 DYN/LOG；地图不变。
6. 同一张地图切俯视/第一人称，查询结果应一致。

### 2.8.9 场景 I：沙盒修改

1. AI 挖掉/放下一个 tile；记录 chunk(64×64)/坐标/旧值/新值/工具。
2. 永久修改写 VAR(`scope:"save"`, chunk diff)；瞬时流体写 DYN。
3. 只标记该 chunk 脏；HPA*/路线缓存局部失效。
4. 下一次路径/碰撞查询用新快照。
5. 读档恢复 VAR；LOG 可回放。
6. 人工可撤销单个修改/整个 chunk。

## 2.9 模块接口契约（伪代码）

```js
// Store：唯一写入口
store.loadBase(mapId, version) -> BaseMap
store.loadProfile(mapId) -> MapProfile
store.loadVars(mapId, scope) -> VarSet[]
store.writeVar(varSet) -> {version, hash}
store.writeVarChunk(mapId, scope, chunk, ops) -> {version}
store.openDyn(sessionId, mapId) -> DynStore
store.writeDyn(facts, {snapshotId}) -> {written, conflicts}
store.appendLog(event) -> {seq}

// Merge：只读
merge.snapshot({mapId, baseVersion, varSet, dynEpoch}) -> WorldSnapshot

// Nav：只读 + 缓存
nav.build(snapshot) -> NavGraph
nav.route(graph, from, to, profile) -> Route
nav.replan(graph, route, changes) -> Route
nav.nearest(graph, at, targets, k) -> Result[]
nav.los(graph, a, b) -> {visible, blockers}
nav.routePlatform(graph, from, to, abilities) -> Route
nav.jump(graph, from, to, abilities) -> {ok, link, reason}
nav.lane(graph, from, to, lane) -> {lanePath, cost}
nav.interact(snapshot, at, verbs) -> InteractionPlan

// View/Interaction：只读 + 输入转换
view.project(canonicalPoint) -> screenPoint
view.unproject(screenPoint) -> canonicalPoint
view.pick(input) -> InteractionTarget
view.verbs(target) -> string[]

// Card：只读
card.brief(snapshot, focus) -> string
card.region(snapshot, regionId) -> string
card.delta(snapshot, since) -> string
card.route(route) -> string

// Tool：唯一出口
mapTool.execute({op, ...}) -> {text, meta}
navTool.execute({op, ...}) -> {text, meta}
```

## 2.10 模块边界与禁止事项

| 模块 | 必须做 | 禁止做 |
|---|---|---|
| BASE | 版本化、可校验、可回滚 | 运行时修改、存临时敌人 |
| VAR | 显式条件、可预览、可回滚 | 整图替换、无条件下覆盖 |
| DYN | TTL、conf、source、冲突记录 | 存地形、永久变化、无 TTL 膨胀 |
| LOG | append-only、可压缩、可回放 | 修改历史、存截图（默认） |
| Nav | 只读快照、缓存可失效 | 写地图、调用云端模型 |
| Card | 结论化、稳定 ID、token 参考值 | 输出全图、输出几何、长解释 |
| View/Interaction | 显示/输入/交互判定 | 改地图真值、做 3D、替代导航 |
| Capture/Reflex Adapter | 取帧/执行测试/回读 | 写地图真值、绕过安全限速 |
| MemoryProvider | 导出/导入/预览/统计 | 直接覆盖本地、解析反射脚本内部 |
| Tool | 结构化输出、错误码、meta 分离 | 直接读文件、阻塞主线程、泄露路径 |

---

# 3. 四大数据模块的详细制作过程与工具

> **四大数据模块 = BASE / VAR / DYN / LOG。**  
> 本章按“目标 → 输入 → 步骤 → 工具 → 质量门槛 → 测试（含允许误差）→ 常见坑 → 验收”展开。  
> 新人按顺序做，不要跳步；每一步都有可执行的验收命令/检查项。

---

## 3.1 BASE：基准地图

### 3.1.1 目标与产出

**目标**：把一张 2D 地图的“永久事实”变成可查询、可版本化、可校验的数据。

**产出**：

```text
maps/<map_id>/
├─ base.json          # 元数据 + 实体 + 区域
├─ walkable.bin       # 2D 可行走位图
├─ terrain.rle        # 2D 地形 RLE
├─ nav_nodes.json     # 2D 路点（可选）
├─ nav_edges.json     # 2D 边（可选）
├─ poi_dist.bin       # POI 距离矩阵（可选）
└─ meta.json          # 构建信息/哈希/来源
```

### 3.1.2 输入路线（全量）

| 路线 | 适用 | 成本 | 精度 | 当前建议 |
|---|---|---|---|---|
| **A. 文件导入** | Tiled TMX、LDtk JSON、RPG Maker MV/MZ、CSV/通用 JSON | 最低 | 最高 | **首选** |
| **B. 游戏数据解包** | 能从游戏资源/存档读到地图 | 中 | 高 | 按游戏写 adapter；只读用户本机文件 |
| **C. 截图/AI 自动提取** | 没有地图文件、只有画面 | 中 | 中 | AI 自动提取 + 人工主动纠正 |
| **D. 人工标注/内置编辑器** | 小地图/原型/测试/修正 | 低–高 | 高 | 轻量/高级两种模式 |
| **E. 混合** | 导入 + AI + 人工 | 中 | 最高 | 推荐：导入打底，AI 补全，人工纠正 |

> **导入原则**：人工导入优先；不能导入就“截图 + AI 自动提取 + 人工主动纠正”；AI 自动提取是第二条主路，不是临时补丁。

### 3.1.3 坐标与标定（BASE 的第一步）

**输入**：一张 2D 地图截图/小地图/地图文件（TMX/LDtk/RPGM/CSV/JSON）。

**步骤**：

1. 确定地图类型：`grid2d` / `isometric2d` / `hex2d` / `world2d` / `graph2d` / `lane2d`。
2. 选 4 个控制点（地图四角/小地图四角/已知 POI）。
3. 计算 2D 仿射或单应矩阵。
4. 选 5 个检查点，计算 RMSE。
5. 保存 `coord.calibration`。
6. 如果 RMSE > 1 tile，回到第 2 步；不要硬用。

**按视角的差异**：

- 俯视/等距/六边形：标定到 canonical 网格。
- 横版：标定到 `world2d`；跳跃参数另由 AI 试跳记录，不要用标定代替物理。
- 网格第一人称：标定到 `grid2d`；另存 `facing` 初始朝向。
- 点击式：不需要世界标定；hotspot 直接用屏幕多边形/矩形 + 房间图。
- 车道：标定到 lane/spline；不需要逐格。

**工具**：

- OpenCV `findHomography` / `estimateAffine2D`（Python/JS）。
- 自写最小二乘（4 点仿射）。
- 手工在截图里点 4 个点（可以先用简单的 HTML/Canvas 工具）。

**允许误差**：

- 控制点 RMSE ≤ 0.5 tile。
- 检查点最大误差 ≤ 1 tile（或 ≤2% 地图短边）。
- 等距地图的 tile 宽高比误差 ≤ 2%。

### 3.1.4 BASE 的构建步骤（10 步）

> **先按 `profile.perspective` 分支**：俯视/等距/横版/沙盒/第一人称/点击式/车道，后续步骤的“图层/实体/导航”不同。  
> 下面 10 步是通用骨架；每类视角的差异见 §1.14 和 §4.9B/§4.9C/§4.9D。

#### 步骤 1：确定地图边界与 tile 尺寸

- 输入：截图/地图文件。
- 输出：`size=[w,h]`、`tile=[tw,th]`、`origin`。
- 检查：地图边界不裁切；tile 尺寸能被截图宽高整除（或记录余量）。
- 允许误差：边界 ≤1 tile；tile 尺寸 ≤1px。

#### 步骤 1b：声明 Map Profile（决定后续所有步骤）

```json
{
  "perspective": "top_down|isometric|side_view|sandbox|first_person|point_click|lane",
  "movement": "grid4|grid8|free2d|platformer|graph|lane",
  "gravity": false,
  "abilities": ["jump","dash","climb","glide","grapple"],
  "interaction": "proximity|raycast|mouse|graph",
  "view": "top_down|isometric|side_view|grid_fp|point_click",
  "canonical": "grid2d|world2d|isometric2d|hex2d|graph2d|lane2d"
}
```

**检查**：

- 视角/移动/交互三者一致（例：side_view + platformer + proximity/按键）。
- canonical 与坐标类型一致（例：point_click 用 `graph2d`）。
- 后续步骤只填该 profile 需要的层；不需要的层写 `null`。

#### 步骤 2：生成 walkable 位图

- 输入：地形图/颜色规则/碰撞层。
- 输出：`walkable.bin`（1 bit/tile，1=可走）。
- 规则：
  - 地板/道路/草地/桥 = 可走。
  - 墙/水/深渊/装饰 = 不可走。
  - 门/楼梯 = 可走，但加 `portal` 或 `link`。
- 工具：OpenCV 颜色阈值/连通域；Tiled 碰撞层；RPG Maker 图块通行度。
- 允许误差：合成地图 0 错；真实截图 ≤2% tile 错，且关键通道 0 错。
- **按 profile 分支**：
  - 横版/自由 2D：不用 walkable 位图；用 2D 碰撞多边形 + 平台段 + jump links。
  - 网格第一人称：walkable = 可进入格子 + 门/事件。
  - 点击式：不需要 walkable；用房间图 + hotspot。
  - 车道：不需要 walkable；用 lane/waypoint。

#### 步骤 3：生成 terrain/cost 层

- 输入：地形分类。
- 输出：`terrain.rle` + `cost` 表。
- 默认 cost：
  - 道路 1.0；草地 1.2；沙地 1.5；水（可走）2.0；危险区 3.0。
  - 不可走 = ∞。
- 工具：颜色聚类 + 手工覆盖；`terrain.rle` 用 RLE 压缩。
- 允许误差：cost 误差 ≤10%（只影响路线偏好，不影响可达性）。
- **按 profile 分支**：横版用“地面材质/摩擦/伤害”而不是 tile cost；第一人称用“格子代价/转向代价”；点击式用“交互代价/条件”。

#### 步骤 4：划区域（regions）

- 输入：地图布局。
- 输出：`regions[]`（2D 多边形 + 名称 + tags）。
- 规则：
  - 每个区域是一个连通/近似连通的多边形。
  - 区域不重叠；边界允许 1 tile 重叠，但 ID 唯一。
  - tags：`safe/hostile/shop/resource/boss/water/indoor`。
- 工具：手工多边形；OpenCV `findContours` 辅助；`earcut` 做三角化（可选）。
- 允许误差：区域边界 ≤2 tile；关键区域（商店/Boss）0 错。

#### 步骤 5：标注 POI/出生点/塔位/资源/目标

- 输入：截图/地图文件/OCR。
- 输出：`entities` 各数组。
- 规则：
  - 每个实体有稳定 ID、2D 坐标、kind、name（可选）。
  - 坐标取“实体中心”或“交互点”，并在 `meta` 注明。
  - 未知名称写 `?`，不要编。
- 按 profile 追加：
  - 横版：`jump_links`、`one_way`、`ladders`、`moving_platforms`。
  - 第一人称：`hotspots`、`facing`、`doors`、`events`。
  - 点击式：`hotspots`、`verbs`、`requires`、`results`。
  - 沙盒：`destructible`、`liquids`、`buildable`。
  - 车道：`lanes`、`waypoints`、`spawns`。
- 工具：手工点击；OCR（RapidOCR）辅助；模板匹配图标；AI 自动识别 + 审计。
- 允许误差：POI 坐标 ≤1 tile；名称 OCR 准确率 ≥95%（清晰文本）；关键 POI 召回 100%。

#### 步骤 6：识别咽喉/瓶颈

- 输入：walkable 位图。
- 输出：`derived.chokes[]`。
- 算法：
  - 对 walkable 做距离变换；局部极小宽度处 = 候选。
  - 或对区域邻接图找“割点/割边”。
  - AI 自动识别 + 置信度；人工可主动纠正。
- **按 profile**：横版咽喉=窄跳/单行平台；第一人称=门/窄走廊；点击式=关键条件边；车道=汇合/窄道；沙盒=窄通道/唯一通路。
- 工具：OpenCV `distanceTransform`；图论割点算法。
- 允许误差：关键咽喉 0 漏；宽度误差 ≤1 tile。

#### 步骤 7：建 2D 导航图

- 输入：walkable + cost。
- 输出：`nav_nodes.json` / `nav_edges.json`（可选；没有则运行时从栅格生成）。
- 规则（按 profile 分支）：
  - 俯视/等距：8 邻接；对角代价 √2；禁止穿墙角（`corner_cutting=false`）。
  - 横版：平台节点 + `jump/drop/climb/dash` 边；不用 8 邻接。
  - 网格第一人称：格子节点 + 转向代价；门/事件边。
  - 点击式：房间/hotspot 图；`walkTo/use/talk` 边。
  - 沙盒：64×64 chunk 图；脏 chunk 重建。
  - 车道：lane/waypoint 图；不强行用栅格。
  - 路点放在：POI、咽喉、门、楼梯、区域边界、转角、平台边缘。
  - 边带 `cost/risk/conf/requires`。
- 工具：自写栅格图；`PathFinding.js`/`python-pathfinding` 参考；HPA* 参考实现。
- 允许误差：路点覆盖率 ≥95%；关键路径 0 断。

#### 步骤 8：预计算结论

- 输入：导航图 + POI。
- 输出：`derived.distances`、`derived.routes`、区域邻接。
- 内容：
  - POI 两两距离（Dijkstra/HPA*）。
  - 常用路线宏（`home_shop`、`spawn_core`）。
  - 区域邻接图。
  - 横版 jump link 表；第一人称朝向表；点击式交互图；车道图。
  - 经验图冷启动种子（可选）。
- 工具：Dijkstra/A*；矩阵压缩（float32/uint16）。
- 允许误差：距离误差 ≤1%；路线代价误差 ≤2%。

#### 步骤 9：校验与发布

- 校验项：
  - schema 通过。
  - 所有实体在边界内。
  - 所有 POI 可达（或标记 `unreachable` + 原因）。
  - 无重复 ID。
  - 无孤立区域（除非标记 `isolated`）。
  - 坐标 round-trip ≤1 tile。
  - profile 专项：横版 jump link 合法；第一人称 hotspot/射线；点击式条件图；沙盒 chunk 完整；车道图连通。
- 发布（draft）：
  - `version+1`；`hash=sha256(canonical json + binary)`。
  - 写 `meta.json`（构建时间/来源/工具版本）；`meta.status=draft`。
  - 写 LOG `map_load`。
- 完成（freeze）：
  - 校验通过后 `meta.status=completed`；写 `freeze_hash/completed_at/completed_by`。
  - 之后 BASE 只读；修正走 VAR 或新版本。
- 工具：`mapforge validate`、`mapforge publish`、`sha256sum`。

#### 步骤 10：可视化与自动校验（人工可选）

- 输出：一张 2D 调试图（walkable/POI/区域/路线/ID）。
- 检查：
  - 一眼能看出哪里是墙、哪里是路。
  - POI 名字/ID 不重叠。
  - 关键路线不穿墙。
- 工具：OpenCV/Pillow 画图；或简单的 HTML Canvas。
- 允许误差：自动校验 100% 通过；人工可选复核；关键错误 0。

### 3.1.5 BASE 工具汇总

| 阶段 | 工具 | 用途 | 许可证/备注 |
|---|---|---|---|
| 导入 | Tiled（TMX） | 地图格式 | 编辑器 GPL-2.0；只读 TMX 格式，不链接其代码 |
| 导入 | LDtk（JSON） | 地图格式 | 以仓库 LICENSE 为准 |
| 导入 | RPG Maker MV/MZ JSON | 地图/事件 | 只读用户自己的游戏文件 |
| 导入 | CSV/JSON | 通用 | 自写 |
| 导入 | 游戏数据解包 adapter | 按游戏 | 只读用户本机文件 |
| 导入/编辑 | 内置编辑器（轻量/高级） | 标注/画瓦片/调试 | 自写 + DSH Client UI |
| 标定 | OpenCV | 仿射/单应/六边形/轮廓 | Apache-2.0 |
| 横版 | AI 试跳 + 视觉反馈 | jump link 参数 | 自写 + screen-eyes 可选 |
| 位图 | 自写 bitboard | 1 bit/tile | 无依赖 |
| 压缩 | zstd / RLE | 地形/日志 | BSD-3 / 自写 |
| 区域 | earcut / poly2tri | 2D 三角化（可选） | ISC / BSD-3（以仓库为准） |
| 导航 | 自写 A*/HPA* | 2D 寻路 | 本文实现 |
| 校验 | Ajv / 自写 schema | JSON schema | MIT |
| 可视化 | Pillow / Canvas | 调试图 | MIT/浏览器 |
| 哈希 | SHA256 | 版本/备份 | 内置 |

### 3.1.6 BASE 质量门槛（必须全过）

| 门槛 | 指标 | 允许误差 |
|---|---|---|
| Schema | 通过率 | 100% |
| 坐标 | round-trip | ≤1 tile |
| 边界 | 实体越界 | 0 |
| ID | 重复/复用 | 0 |
| 连通性 | 关键 POI 可达 | 100% |
| 关键通道 | 误封 | 0 |
| 区域 | 关键区域错 | 0 |
| 路线 | 穿墙 | 0 |
| 自动校验 | 规则/连通性 | 100% 通过；人工可选复核 |
| 横版 | jump link 合法 | 100%；参数误差 ≤10% |
| 第一人称 | 射线/hotspot | 100% 命中 |
| 点击式 | graph/hotspot | 100% 条件正确 |
| 沙盒 | chunk diff | 1 tile 只脏 1 chunk |
| 车道 | lane 到达 | 100%；不穿墙 |

### 3.1.7 BASE 测试计划（含允许误差）

| 编号 | 测试 | 方法 | 通过标准（允许误差） |
|---|---|---|---|
| B-01 | schema 校验 | Ajv/自写 | 100% 通过；错误行号准确 |
| B-02 | 坐标 round-trip | 随机 1000 点 | 最大误差 ≤1 tile；p95 ≤0.5 tile |
| B-03 | 实体越界 | 全量扫描 | 0 越界 |
| B-04 | 重复 ID | 全量扫描 | 0 重复 |
| B-05 | 关键 POI 可达 | A* 全对 | 100% 可达；不可达必须有原因 |
| B-06 | 关键通道不误封 | 人工黄金图 | 0 误封 |
| B-07 | 区域边界 | 人工黄金图 | 关键区域 0 错；普通区域 ≤2 tile |
| B-08 | 路线穿墙 | 100 条随机路线 | 0 穿墙 |
| B-09 | 距离矩阵 | 对比 Dijkstra | 误差 ≤1% |
| B-10 | 加载性能 | 冷加载 | ≤200ms（10 万 tile） |
| B-11 | 内存 | 加载后 | ≤100MB（1024×1024） |
| B-12 | 自动可读性/校验 | 自动规则 + 可选人工 | 100% 规则通过；关键错误 0 |
| B-13 | 横版 jump link | 1000 条 | 100% 满足 dx/dy/clearance/requires |
| B-14 | 第一人称射线 | 1000 次 | 100% 命中预期 door/event |
| B-15 | 点击式 hotspot | 1000 次 | 100% 命中；条件正确 |
| B-16 | 沙盒 chunk | 1 tile 修改 | 只脏 1 个 64×64 chunk |
| B-17 | 车道图 | 100 条 | 100% 到达；不穿墙 |
| B-18 | 跨视角一致 | 同一图 3 视角 | 查询结果一致 |

### 3.1.8 BASE 常见坑

1. **把截图坐标当世界坐标**：必须先标定；否则路线整体偏移。
2. **用颜色阈值一刀切**：阴影/特效/UI 会误判；要加区域限制 + 置信度 + 人工可主动复核。
3. **忘记禁止穿墙角**：8 邻接允许斜穿墙，路线会“贴墙飞”。
4. **POI 坐标取错**：取图标中心 vs 交互点，差 1–2 tile；要在 `meta` 注明。
5. **ID 复用**：删除的实体 ID 又给新实体；异步结果会写错对象。
6. **把临时障碍写进 BASE**：下一局还在；必须走 DYN。
7. **地图版本没有 hash**：缓存无法失效；路线会拿旧图。
8. **只存 PNG 不存数据**：无法查询；必须存结构化 JSON/二进制。
9. **把横版当 8 邻接栅格**：跳跃不是走格子；必须用平台图 + jump links。
10. **把第一人称当自由 2D**：网格地牢是格子+朝向；点击式是 hotspot 图。
11. **把点击式当连续空间**：它可能根本没有“走路”；用房间/hotspot 图。
12. **沙盒每次全图重算**：必须 64×64 chunk 脏区 + VAR save diff。

### 3.1.9 BASE 验收清单

- [ ] `base.json` schema 通过。
- [ ] `profile` 声明正确（视角/移动/交互/canonical）。
- [ ] `walkable.bin` 可被加载，尺寸与 `size` 一致。
- [ ] 横版 jump link / 第一人称 hotspot / 点击式图 / 沙盒 chunk / 车道图 已按 profile 生成。
- [ ] AI 自动写入带 `source/conf/version`；可审计/回滚。
- [ ] BASE 有 `status=draft|completed`；completed 后不可原地改；freeze_hash 正确。
- [ ] 所有关键 POI 可达。
- [ ] 关键通道没有被误封。
- [ ] 坐标 round-trip ≤1 tile。
- [ ] 无重复/复用 ID。
- [ ] 有一张调试图，非作者能读懂。
- [ ] 有 `meta.json`（来源/时间/工具版本/SHA256）。
- [ ] 有备份/回滚路径。
- [ ] 有 10 条以上测试用例通过。

---

### 3.1.10 BASE 状态机（draft → completed → 冻结）

```text
draft（AI/导入可写）
  → 校验/评审
  → completed（冻结；freeze_hash）
  → 只读；AI 不再改
  → 修正：写 VAR（随时）
  → 结构大改：新建 version+1 draft（parent 指向旧版本），完成后冻结；旧版保留
```

**规则**：

1. `draft` 可写；每次写入带 `source/conf/version`。
2. `completed` 后不可原地改；任何写 BASE 的请求返回 `BASE_FROZEN`。
3. 小修正/沙盒修改走 VAR；不要为了改一个 POI 解冻整张 BASE。
4. 新版本必须显式创建（`parent_version`），旧版本保留；可回滚。
5. `freeze_hash` 与内容不一致 → 拒绝加载/报警。
6. 人工可显式“解冻为新 draft”（需二次确认），但旧 completed 版本仍保留。

**测试**：

| 测试 | 通过标准 |
|---|---|
| completed 后写 BASE | 100% 拒绝；错误码 `BASE_FROZEN` |
| 写 VAR | 100% 成功；不影响 BASE |
| 新版本 | parent/version/hash 正确；旧版可读 |
| freeze_hash 篡改 | 100% 检出 |
| 回滚 | 恢复指定版本；hash 一致 |

## 3.2 VAR：状态变体

### 3.2.1 目标与产出

**目标**：用“覆盖补丁”表达任务/阶段/天气/存档导致的永久变化（含 2D 沙盒的挖/建/永久破坏），避免把永久变化堆进 DYN。

**产出**：

```text
maps/<map_id>/var/
├─ q12_done.json
├─ night.json
└─ ...
```

每个 VAR 文件包含：`var_id/map_id/scope/priority/when/chunks/tiles/entities/portals/meta`；沙盒用 `chunks`（64×64 diff），不复制整图。

### 3.2.2 VAR 的设计约束

1. **不是第二张地图**：只写差异，不复制 BASE。
2. **显式条件**：`when` 必须可判定；不能“靠感觉”。
3. **可预览**：`mapforge var preview` 能叠加到 BASE 上显示。
4. **可回滚**：停用 VAR 后，地图恢复 BASE。
5. **优先级**：多个 VAR 同时激活时，按 `priority` 升序叠加；同字段冲突写 `CONFLICT`。
6. **不写 DYN**：VAR 是“永久/半永久”，DYN 是“本局临时”。
7. **沙盒用 save-scoped + 64×64 chunk diff**：挖/建/永久破坏写 VAR，不写 BASE/DYN。
8. **AI 自动写入 + 审计**：VAR 由 AI 自动生成/激活，但带 `source/conf/version`；人工可主动纠正/回滚。

### 3.2.3 VAR 的构建步骤（8 步）

#### 步骤 1：确定变体边界

- 问：这个变化是“永久/半永久”还是“本局临时”？
- 永久/半永久 → VAR；临时 → DYN。
- 例：任务完成桥修好 = VAR；桥被炸弹临时炸断 = DYN。

#### 步骤 2：定义激活条件

- 支持的条件：
  - `quest`：任务 ID + 状态（`not_started/in_progress/done/failed`）。
  - `phase`：章节/阶段。
  - `flag`：布尔变量。
  - `time`：白天/夜晚/时间段。
  - `weather`：天气。
  - `difficulty`：难度。
  - `save`：存档槽（沙盒永久修改）。
- 条件用 JSON 表达式，不用自然语言。

```json
{ "all": [ { "quest": "Q12", "state": "done" }, { "flag": "bridge_repaired", "eq": true } ] }
```

#### 步骤 3：列出差异

- `chunks`：按 64×64 分块的 `tiles` 差异（沙盒必用）。
- tiles：`{x,y,from,to}`。
- entities：`{op:"add|remove|update", id, ...}`。
- portals：`{op:"enable|disable|update", id, ...}`。
- regions：`{op:"add|remove|update", id, ...}`。
- 不要写“整图替换”。

#### 步骤 4：写 VAR JSON

- 用 schema 校验；`var_id` 唯一；`priority` 整数。
- 每个差异带 `reason`（可选）和 `source`。

#### 步骤 5：预览叠加

- `mapforge var preview --map rpg_m07 --var q12_done --out preview.png`。
- 检查：桥通了、POI 出现了、路线变了、没有误改。

#### 步骤 6：验证条件

- 构造条件真/假两种状态，分别预览。
- 检查：条件假时 VAR 不生效；条件真时生效。
- 检查：多个 VAR 同时激活时，优先级符合预期。

#### 步骤 7：失效与回滚

- 停用 VAR → 地图恢复 BASE。
- 删除 VAR → 所有依赖它的缓存失效。
- 回滚：保留旧 VAR 文件 + 版本号。

#### 步骤 8：发布与记录

- `var_version+1`；写 LOG `var_activate/deactivate`。
- 更新 Map Card 的 `EVENT/RULE` 段。

### 3.2.4 VAR 工具汇总

| 阶段 | 工具 | 用途 |
|---|---|---|
| 条件 | JSON Logic / 自写 evaluator | 条件判定 |
| 校验 | Ajv | schema |
| 预览 | Pillow/Canvas | 叠加显示 |
| 差异 | 自写 diff | 只写变化 |
| 版本 | SHA256 | 变体哈希 |
| 回滚 | Git/备份 | 恢复旧 VAR |

### 3.2.5 VAR 测试计划（含允许误差）

| 编号 | 测试 | 方法 | 通过标准（允许误差） |
|---|---|---|---|
| V-01 | schema | Ajv | 100% 通过 |
| V-02 | 条件真 | 构造状态 | VAR 生效，差异 100% 正确 |
| V-03 | 条件假 | 构造状态 | VAR 不生效，0 泄漏 |
| V-04 | 多 VAR 优先级 | 3 个变体叠加 | 结果符合优先级；冲突有记录 |
| V-05 | 回滚 | 停用 | 恢复 BASE；0 残留 |
| V-06 | 缓存失效 | 激活/停用 | 相关路线 100% 失效 |
| V-07 | 性能 | 10 个 VAR | 合并 ≤20ms |
| V-08 | 可读性 | 预览图 | 非作者能指出变化 |
| V-09 | 冲突 | 两个 VAR 改同一格 | 写 CONFLICT；不静默覆盖 |
| V-10 | 版本 | 发布/回滚 | hash 一致；可复现 |
| V-11 | 沙盒 save diff | 改 1 tile / 1000 tile | 只写 1 chunk / 按 chunk 分片；读档恢复 100% |
| V-12 | VAR 叠加 | 任务 + 存档 + 天气 | 优先级正确；0 静默覆盖 |

### 3.2.6 VAR 常见坑

1. **把临时障碍写 VAR**：下一局还在；应该写 DYN。
2. **VAR 复制整张地图**：体积大、diff 难、容易漂移。
3. **条件不可判定**：`when: "任务差不多完成了"`；必须用结构化条件。
4. **优先级混乱**：两个 VAR 改同一格，结果依赖加载顺序；必须显式 priority。
5. **停用不干净**：缓存没失效，路线还走旧桥。
6. **VAR 里写 DYN 的 TTL**：VAR 没有 TTL；TTL 是 DYN 的概念。

### 3.2.7 VAR 验收清单

- [ ] 至少 2 个变体（任务前/任务后）。
- [ ] 条件真/假都能预览。
- [ ] 多 VAR 叠加有优先级/冲突记录。
- [ ] 停用后完全恢复 BASE。
- [ ] 相关缓存 100% 失效。
- [ ] 有 VAR 版本/哈希/回滚路径。
- [ ] 沙盒 save-scoped chunk diff 可读档恢复；1 tile 只脏 1 chunk。
- [ ] Map Card 能看到 VAR 的影响。

---

## 3.3 DYN：动态缓存

### 3.3.1 目标与产出

**目标**：把“这一局现在发生了什么”写成带 TTL、带置信度、可冲突、可回放的 2D 事实。

**产出**：

```text
~/.dsh/dsh-map/sessions/<session_id>/dyn.db
```

> 当前落地（2026-11-12）：DYN V2 默认使用 `maps/<id>/dyn/dyn.sqlite`（SQLite WAL，schema `dsh-map/dyn/2`，兼容读 `dyn/1`）；`state.json` 保留为导入/导出格式，`dyn/backend.json` 标记当前后端。已补 `DynWriter`、`dyn sweep`、四道纯函数闸、显式 `dyn promote/demote`、`dyn_conflicts` 冲突表、`dyn archive` 快照与 `dyn migrate/export`。自动提升规则、跨会话归档留待后续阶段。

表：`dyn_facts`、`dyn_conflicts`、`dyn_meta`。

### 3.3.2 DYN 写入四道闸（沿用旧设计）

```text
候选事实
  │
  ├─ 闸 1：传感器闸
  │    conf < 0.35？面积过小？UI 区域？阴影/特效？ → 丢
  │
  ├─ 闸 2：语义闸
  │    只留 unit/building/resource/obstacle/objective；
  │    粒子/弹道/飘字/纯特效 → 丢
  │
  ├─ 闸 3：持久性闸
  │    跟踪年龄、位移模式、是否反复出现；
  │    路过 vs 存在 → 区分
  │
  └─ 闸 4：决策相关性闸
       是否影响寻路/生存/任务/经济？
       否 → 只写 LOG，不写 DYN
```

**评分**：

```text
keep = salience × persistence × novelty × confidence × relevance / cost
```

硬规则优先（不对称）：

- 挡路、威胁、任务目标、资源 **必留**。
- 闲逛 NPC 逐帧位置、粒子、UI **必丢**。
- 先保“漏记率”，再压“误记率”。

### 3.3.3 DYN 的 TTL 与置信度

| 类型 | TTL | 置信度衰减 | 说明 |
|---|---|---|---|
| 弹道/技能 | 0.2s | 线性到 0 | 只做危险提示，不参与寻路 |
| 移动单位 | 2–5s | 每秒 -0.1 | 过期变 `last_known` |
| 建筑/固定单位 | 30s | 每 10s -0.05 | 变化慢 |
| 临时障碍 | 20s–2min | 按游戏 | 消失后恢复 |
| 任务事件 | scope | 不衰减 | 由任务状态驱动 |
| 地形 | ∞ | 不衰减 | 不应写 DYN |

**规则**：

- `conf < 0.35` 的事实不写 DYN（写 LOG 即可）。
- `conf` 只降不升，除非有新观测。
- TTL 到期后，`state=last_known`，不直接删除；保留到 `last_seen + 2×TTL`，供回放/风险提示。
- 真正删除时写 LOG `dyn_expire`。

### 3.3.4 闲逛 NPC 的“活动包络”

不要记录每个 NPC 的逐帧位置；记录：

```json
{
  "id": "N3",
  "kind": "npc",
  "anchor": "P1",
  "zone": "R2",
  "schedule": "06:00-22:00",
  "role": "shopkeeper",
  "blocking": false,
  "conf": 0.9,
  "ttl": 3600
}
```

只有以下情况写精确位置：

- 离开 `zone`。
- 挡路（`blocking=true`）。
- 任务需要精确交互。
- 玩家/镜头附近（`near` 查询）。

### 3.3.5 迷雾与 last_known

- `state=current`：本次观测可见。
- `state=last_known`：最后已知位置，可能已过期。
- `state=inferred`：由轨迹/规则推断，不是直接观测。
- `state=conflict`：多来源冲突，未裁决。
- `state=dead`：已确认消失/死亡。

**路线规则**：

- `current` 的敌人可以当“硬障碍/高风险”。
- `last_known` 只能当“风险”，不能当“墙”。
- `inferred` 只做提示，不参与硬寻路。
- 迷雾中“看不见”不等于“没有”；Map Card 用 `?`。

### 3.3.6 DYN 的构建步骤（10 步）

#### 步骤 1：建表

```sql
CREATE TABLE dyn_facts (
  id TEXT NOT NULL,
  map_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  x REAL, y REAL,
  zone TEXT,
  state TEXT NOT NULL,
  owner TEXT,
  observed_at REAL NOT NULL,
  last_seen REAL NOT NULL,
  updated_at REAL NOT NULL,
  conf REAL NOT NULL,
  ttl REAL NOT NULL,
  scope TEXT NOT NULL,
  source TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload TEXT,
  PRIMARY KEY (id, map_id)
);
CREATE INDEX idx_dyn_map_kind ON dyn_facts(map_id, kind);
CREATE INDEX idx_dyn_zone ON dyn_facts(map_id, zone);
CREATE INDEX idx_dyn_seen ON dyn_facts(last_seen);
```

#### 步骤 2：实现写入队列

- 所有写入进队列；单写者批量提交。
- 批量窗口：100ms 或 100 条，先到先写。
- 事务：`BEGIN IMMEDIATE` → upsert → `COMMIT`。
- 失败：回滚 + 重试 1 次 + 写 LOG `error`。

#### 步骤 3：实现四道闸

- 每道闸是纯函数，输入 `candidate`，输出 `keep/drop + reason`。
- 可配置阈值；默认值写 `config.json`。
- 单测：每道闸至少 10 个正/负样本。

#### 步骤 4：实现 TTL 扫描

- 每 500ms 扫描一次过期项（或按 `last_seen` 索引）。
- 过期：`state=last_known`；超过 2×TTL 删除。
- 删除写 LOG `dyn_expire`。
- 扫描不阻塞查询；用后台 worker。

#### 步骤 5：实现冲突写入

- 新值与旧值差异 > 阈值 → 写 `dyn_conflicts`。
- 不覆盖旧值；`dyn_facts` 保留主值 + `conf`。
- 冲突记录带双方 `source/conf/as_of`。

#### 步骤 6：实现提升/降级

- **提升**：连续 N 次观测 + 与任务/世界状态相关 → DYN 候选 → VAR/BASE（AI 自动 + 审计；人工可纠正）。
- **降级**：长期未观测 → `last_known` → 删除。
- 规则写 `promotion.json`；默认 `N=5`，窗口 10s。

#### 步骤 7：实现“附近”查询

```sql
SELECT * FROM dyn_facts
WHERE map_id=? AND last_seen > ? AND
      x BETWEEN ? AND ? AND y BETWEEN ? AND ?
ORDER BY (x-?)*(x-?) + (y-?)*(y-?) ASC
LIMIT ?;
```

- 先用 R*Tree/网格索引粗筛；再精算距离。
- 结果带 `dist/conf/state`。

#### 步骤 8：实现“增量”查询

```sql
SELECT * FROM dyn_facts
WHERE map_id=? AND updated_at > ?
ORDER BY updated_at ASC
LIMIT 100;
```

- 只返回变化；`delta` 文本用 `+ ~ -` 前缀。
- 超过 100 条 → 返回摘要 + “请求更多”。

#### 步骤 9：实现回放

- LOG 里记录每次 DYN 写入/过期。
- `replay(session, t)` 重建 `t` 时刻的 DYN 视图。
- 用于调试/评估，不注入上下文。

#### 步骤 10：实现清理/归档

- 对局结束：`dyn.db` 归档到 `sessions/<id>/dyn-final.db`。
- 超过 N 局：删除最旧；保留摘要/LOG。
- 不删除正在使用的 DB。

### 3.3.7 DYN 工具汇总

| 阶段 | 工具 | 用途 |
|---|---|---|
| 存储 | SQLite WAL | 高频写、事务、索引 |
| 空间索引 | SQLite R*Tree / 网格 | 附近查询 |
| 队列 | 自写 ring buffer | 批量写 |
| TTL | 定时器/worker | 过期扫描 |
| 冲突 | 自写 diff | 多来源 |
| 回放 | LOG + reducer | 重建状态 |
| 指标 | `perf_hooks` | 写延迟/扫描耗时 |

### 3.3.8 DYN 测试计划（含允许误差）

| 编号 | 测试 | 方法 | 通过标准（允许误差） |
|---|---|---|---|
| D-01 | 四道闸 | 40 个正/负样本 | 误丢 ≤2%；漏记 ≤5% |
| D-02 | TTL | 1000 条事实 | 过期误差 ≤100ms；无提前删除 |
| D-03 | 置信度衰减 | 模拟 10s | 误差 ≤0.02 |
| D-04 | 冲突 | 100 次冲突写 | 100% 记录；0 静默覆盖 |
| D-05 | 提升 | 5 次观测 | 100% 候选；0 自动改 BASE |
| D-06 | 附近查询 | 10k 事实 | p95 ≤5ms；结果误差 ≤1 tile |
| D-07 | 增量查询 | 100 次变更 | 100% 包含；0 重复 |
| D-08 | 内存 | 2h 运行 | ≤200MB；增长 ≤1MB/h |
| D-09 | 崩溃恢复 | kill -9 | WAL 恢复；0 数据丢失（已提交） |
| D-10 | 回放 | 100 个时间点 | 状态哈希一致；误差 0 |
| D-11 | 并发 | 4 写 + 8 读 | 0 死锁；p95 ≤10ms |
| D-12 | 清理 | 100 局 | 最旧归档；0 删错 |
| D-13 | 沙盒瞬时 | 流体/掉落 1000 次 | TTL 正确；0 写进 VAR/BASE |

### 3.3.9 DYN 常见坑

1. **把地形写 DYN**：每局重复、膨胀、重启丢失。
2. **没有 TTL**：敌人位置永远“现在”，路线被幽灵挡住。
3. **conf 不衰减**：旧观测和新观测一样可信。
4. **静默覆盖**：两个来源冲突，最后写入者赢；无法追溯。
5. **逐帧写**：每秒 30 次写 DB，卡顿；必须批量/节流。
6. **在查询中途改 DYN**：结果不一致；必须快照隔离。
7. **把 UI/粒子写进来**：DYN 被噪声淹没。
8. **忘记归档**：session 目录无限增长。

### 3.3.10 DYN 验收清单

- [ ] 四道闸有单测。
- [ ] TTL/衰减/过期有单测。
- [ ] 冲突 100% 记录。
- [ ] 附近/增量查询有性能测试。
- [ ] 2h soak 无泄漏。
- [ ] 崩溃恢复 0 丢已提交数据。
- [ ] 回放状态一致。
- [ ] 对局结束能归档。
- [ ] Map Card 的 `?/!` 标记正确。

---

## 3.4 LOG：事件日志

### 3.4.1 目标与产出

**目标**：append-only 记录“发生过什么”，用于回放、评估、调试、学习；**不注入上下文**。

**产出**：

```text
~/.dsh/dsh-map/maps/<map_id>/log/2026-11-06.jsonl.zst
~/.dsh/dsh-map/sessions/<session_id>/log.jsonl
```

- 当前落地（2026-11-13）：LOG V2 使用 `maps/<id>/log/events.jsonl` 活动文件 + `log/parts/part-NNNNNN.jsonl[.zst|.gz]` 分段，append-only JSONL；已实现 seq/schema 校验、CLI、B-26、只读 `replay`（内存时光机，可用 `--context` 合并 VAR、`--from/--to` 计算路线）、`metrics`、冲突事件，以及 `log rotate/compress/segments`（跨段 seq 连续、zstd 压缩并在删除前逐字节校验）。保留与摘要压缩已实现：`log retention` 先调用 `log archive` 把已封口分段合并为 `log/days/YYYY-MM-DD.jsonl` 并写入 `log/summaries/YYYY-MM-DD.json`（事件计数、分类型计数、路线成功率计数、`events_hash`），校验通过后才删除原始分段；`log summaries` 输出每日摘要与汇总指标；`log privacy` 扫描截图/密钥/长文本；`log days` 按 UTC 日汇总。当前边界：归档按「段内最新事件」归日，不拆分单段；摘要不保留逐事件明细，需要逐事件时必须读 `days/`。

### 3.4.2 事件类型

| 类型 | 何时写 | 关键字段 |
|---|---|---|
| `map_load` | 加载 BASE | `map_id, version, hash` |
| `map_unload` | 卸载 | `map_id` |
| `var_activate` | VAR 生效 | `var_id, priority, when` |
| `var_deactivate` | VAR 停用 | `var_id` |
| `dyn_write` | DYN 写入 | `id, kind, pos, conf, source` |
| `dyn_expire` | DYN 过期 | `id, last_seen` |
| `entity_spawn` | 新实体 | `id, kind, pos` |
| `entity_move` | 移动 | `id, from, to` |
| `entity_despawn` | 消失 | `id, reason` |
| `poi_discover` | 发现 POI | `id, name, pos` |
| `route_request` | 请求路线 | `from, to, profile` |
| `route_result` | 返回路线 | `route_id, cost, risk, eta` |
| `action_result` | 动作结果 | `action, ok, reason` |
| `ai_test` | AI 试跳/交互测试 | `map_id, test, params, result` |
| `ai_label` | AI 自动标注 | `map_id, id, label, conf, source` |
| `profile_change` | 视角/profile 变化 | `map_id, old, new` |
| `settings_change` | DSH 设置页修改 | `key, old, new, user` |
| `conflict` | 冲突 | `entity_id, field, values` |
| `error` | 错误 | `code, message` |
| `degrade` | 降级 | `level, reason` |

### 3.4.3 事件格式

- 一行一个 JSON（JSONL）。
- 必填：`seq/t/type/map_id/source/v`。
- 可选：`session/actor/payload`。
- 单个事件 ≤64KB；超过则拆分/引用。
- 压缩：zstd；按天/按对局切分。

### 3.4.4 LOG 的构建步骤（8 步）

#### 步骤 1：定义事件 schema

- 用 JSON schema；每个类型有 `payload` 子 schema。
- 版本化：`v=1`；升级时兼容旧事件。

#### 步骤 2：实现 append 队列

- 单写者；批量写；`fsync` 可配置（默认 1s）。
- 写失败：重试 + 本地 buffer；不阻塞查询。
- 事件序号单调递增。

#### 步骤 3：实现轮转

- 按天/按大小（如 64MB）切分。
- 文件名：`YYYY-MM-DD.jsonl` / `part-0001.jsonl`。
- 压缩：zstd；保留 `.jsonl.zst`。

#### 步骤 4：实现索引

- 轻量索引：`seq → offset`；或 SQLite 索引表。
- 查询：按时间/类型/实体 ID。
- 当前不建全文索引；需要时上 FTS5。

#### 步骤 5：实现回放

- `replay(mapId, t)`：从 BASE 开始，按时间应用 VAR/DYN 事件。
- 输出：`WorldSnapshot` at `t`。
- 用于调试/评估；不用于实时查询。

#### 步骤 6：实现压缩

- 保留最近 N 天原始事件；更旧只保留摘要（每天/每局）。
- 摘要包含：地图版本、对局时长、关键事件计数、路线成功率。
- 压缩前备份；压缩后校验条数/哈希。

#### 步骤 7：实现隐私/脱敏

- 默认不存截图；如存，单独目录 + 脱敏。
- 不存用户输入原文；只存结构化动作。
- 日志路径不进入模型上下文。

#### 步骤 8：实现评估指标

- 从 LOG 算：路线成功率、最优性差距、平均延迟、token/局、缓存命中率、过期率。
- 输出 `metrics.json`；供路线图/回归使用。

### 3.4.5 LOG 工具汇总

| 阶段 | 工具 | 用途 |
|---|---|---|
| 写入 | Node `fs` + 队列 | append-only |
| 压缩 | zstd | 日志压缩 |
| 索引 | SQLite/offset | 查询 |
| 回放 | 自写 reducer | 重建状态 |
| 评估 | Python/pandas | 指标 |
| 可视化 | matplotlib/Canvas | 路线/热图 |

### 3.4.6 LOG 测试计划（含允许误差）

| 编号 | 测试 | 方法 | 通过标准（允许误差） |
|---|---|---|---|
| L-01 | append | 100k 事件 | p95 ≤1ms；0 丢失 |
| L-02 | 顺序 | 并发写 | seq 单调；0 重复 |
| L-03 | 轮转 | 64MB | 切分正确；0 截断 |
| L-04 | 压缩 | 1GB→ | 压缩率 ≥5×；解压 100% 一致 |
| L-05 | 回放 | 100 个时间点 | 状态哈希一致 |
| L-06 | 崩溃 | kill -9 | 最后 1s 可丢；之前 0 丢 |
| L-07 | 查询 | 1M 事件 | p95 ≤50ms（按索引） |
| L-08 | 隐私 | 扫描 | 0 截图/0 用户原文 |
| L-09 | 指标 | 10 局 | 与手工统计误差 ≤1% |
| L-10 | 容量 | 30 天 | ≤5GB（压缩后） |

### 3.4.7 LOG 常见坑

1. **把 LOG 当上下文**：日志很大，绝不能全塞给模型。
2. **同步 fsync 每条**：写入慢；批量 + 定时 fsync。
3. **不压缩**：一个月几十 GB。
4. **不轮转**：单文件损坏全丢。
5. **记录截图/base64**：隐私/体积爆炸。
6. **没有 seq**：无法定位/回放。
7. **压缩后不校验**：静默丢数据。

### 3.4.8 LOG 验收清单

- [ ] 事件 schema 通过。
- [ ] append 100k 无丢失。
- [ ] 轮转/压缩/解压一致。
- [ ] 回放状态一致。
- [ ] 崩溃恢复符合预期。
- [ ] 隐私扫描通过。
- [ ] 能算 6 个核心指标。
- [ ] 30 天容量可控。
- [ ] 日志不进入模型上下文。

---

## 3.5 MemoryPack 标准预留（后期实现）

> **本期不实现完整打包/导入**；只做字段、接口、路径、哈希、版本、签名的预留，保证后期能直接接。  
> 详细格式见 §1.16；下面的“制作/导入/测试”是后期施工参考，不计入本期工期。

### 3.5.1 目标与产出

**目标**：一次导出，在另一台 Windows + DSH + 同插件上导入后，AI 能直接查询地图、复用经验、继续训练。

**产出**：`dsh-map-pack/` 或 `.zip`（可选 zstd）。

### 3.5.2 输入

| 输入 | 来源 | 说明 |
|---|---|---|
| BASE/VAR | Store | 地图、chunks、nav、jump_links、hotspots、lanes |
| 校准 | Store | 多套 `game_signature+分辨率+DPI` |
| 经验 | Experience Store | 边权/路线/RouteCase |
| 反射 | ReflexAdapter | 脚本/触发/状态/轨迹（opaque） |
| 视觉 | Prototype Store | 嵌入/原型/OCR 修正/场景签名 |
| 适配 | Policy Store | 参数/阈值/提示词变体/实验结果 |
| DYN/LOG/截图 | Session Store | 全量包包含；分享包可排除 |
| 模型 | Model Store | LoRA/嵌入权重（`models/`） |

### 3.5.3 后期导出步骤（10 步，本期不执行）

1. **冻结快照**：对当前 BASE/VAR/DYN/LOG 取只读快照；记录版本/hash。
2. **收集记忆**：按 §1.16.1 表逐项收集；缺失项写 `null`，不要伪造。
3. **脱敏/筛选**：按 `full/share/minimal` 过滤；列出敏感项/体积。
4. **路径归一化**：所有路径改相对 `pack://`；去掉盘符/用户名。
5. **生成 manifest**：pack_id/version/schema/plugin/capabilities/dependencies/compatibility/privacy。
6. **写自描述文档**：README/MAP_CARD/TOOLS/EXAMPLES；给 AI 看的短摘要。
7. **逐文件哈希**：SHA256；写入 `files[]`。
8. **签名**：可选 Ed25519；无签名标 `unsigned`。
9. **打包**：zip（Windows 友好）；大包可选 zstd；校验可解压。
10. **验证**：干净 profile 导入 → 计数/hash/AI 查询 → 通过后发布。

### 3.5.4 后期导入步骤（8 步，本期不执行）

1. 选择文件（设置页/CLI）。
2. 校验 zip/SHA256/签名/版本。
3. 解析 manifest；检查依赖/模型/插件。
4. dry-run：新增/冲突/体积/隐私。
5. 冲突选择：merge/replace/keep-both/skip。
6. 备份本地；导入到临时目录。
7. 迁移 schema；校验计数/hash。
8. 自动加载；失败回滚。

### 3.5.5 工具

| 工具 | 用途 |
|---|---|
| zip/zstd | 打包/压缩 |
| JSON Schema/Ajv | manifest 校验 |
| SHA256 | 完整性 |
| Ed25519/minisign | 可选签名 |
| SQLite backup API | DYN/缓存快照 |
| Map Forge CLI | `pack export/import/verify/diff/merge` |
| DSH 设置页 | 一键导入/导出/预览 |

### 3.5.6 后期测试（含允许误差，不在当前门禁）

| 编号 | 测试 | 通过标准 |
|---|---|---|
| MP-01 | 导出→导入干净 profile | 记忆计数/hash 100% 一致 |
| MP-02 | AI 查询 | 地图/路线/经验/反射/视觉/适配均可用 |
| MP-03 | 跨分辨率校准 | 自动选对；失败提示重校准 |
| MP-04 | schema 迁移 | 旧包导入 0 丢失 |
| MP-05 | 冲突 | dry-run 准确；四种策略正确 |
| MP-06 | 签名 | 篡改 100% 检出；未签名警告 |
| MP-07 | 隐私 | share 包 0 截图/DYN/日志 |
| MP-08 | 大包 | 1GB ≤2min；内存 ≤500MB |
| MP-09 | 自动加载/回滚 | 成功可用；失败 100% 回滚 |
| MP-10 | 训练复现 | 反射/策略/测试证据完整 |

### 3.5.7 本期验收（只验标准预留）

**本期（标准预留）**：

- [ ] 所有记忆类型有 `schema_version/source/created_at/hash`。
- [ ] 路径无绝对盘符/用户名；包内路径用相对/`pack://`。
- [ ] 校准按 `game_signature+分辨率+DPI` 多套存储。
- [ ] `MemoryProvider` 接口存在；`pack_*` op 名称/返回形状已预留。
- [ ] 不允许“只有本机绝对路径才能读”的设计。
- [ ] 包内文档模板（README/MAP_CARD/TOOLS/EXAMPLES）已留位。

**后期（真正打包时）**：

- [ ] manifest 完整/可校验。
- [ ] 导出→导入计数/hash 一致；AI 可直接查询。
- [ ] 预览/冲突/回滚/签名/隐私/大包测试通过。
- [ ] 干净机器导入后 AI 能直接查询。

---

# 4. 导航系统：A*、JPS、HPA*、D* Lite 与经验寻路

> **本章只讨论 2D。**  
> 不讨论 3D navmesh、体素、高度图、飞行/游泳三维路径。  
> 目标：AI 问“怎么去”，工具在**毫秒级**返回“地标 + 代价 + 风险”，而不是让模型心算。

## 4.1 2D 导航栈总览

```mermaid
flowchart TB
  SNAP[WorldSnapshot 2D] --> GRID[栅格图 Grid2D]
  SNAP --> WAY[路点图 Waypoint2D]
  SNAP --> PORTAL[传送图 Portal2D]
  GRID --> ASTAR[A* 精确]
  GRID --> JPS[JPS/JPS+ 均匀代价]
  GRID --> HPA[HPA* 大图]
  GRID --> DSTAR[D* Lite 动态]
  GRID --> THETA[Theta* Any-angle 可选]
  GRID --> FLOW[Dijkstra Map/Flow Field]
  WAY --> EXP[经验路网 Experience Graph]
  PORTAL --> CROSS[跨图路线]
  ASTAR --> ROUTE[Route]
  JPS --> ROUTE
  HPA --> ROUTE
  DSTAR --> ROUTE
  THETA --> ROUTE
  EXP --> ROUTE
  FLOW --> ROUTE
  CROSS --> ROUTE
  ROUTE --> CACHE[Route Cache]
  CACHE --> TEXT[地标级路线文本]
```

### 4.1.1 选型决策树

```text
地图多大？
├─ ≤ 256×256：A*（均匀代价可 JPS）
├─ 256×256 – 1024×1024：HPA*（分簇 16×16）
└─ > 1024×1024：HPA* 多级 + 经验图

代价是否均匀？
├─ 是：JPS/JPS+
└─ 否：A* / HPA*（A* 支持任意 cost）

障碍是否动态？
├─ 偶尔：D* Lite / 局部重算
└─ 每帧：Flow Field / D* Lite + 节流

是否需要平滑路径？
├─ 是：Theta* / 后处理 LOS 平滑
└─ 否：A*

是否大量单位共享目标？
├─ 是：Dijkstra Map / Flow Field
└─ 否：单 agent A*/HPA*

是否重复走同一条路？
├─ 是：经验图 + Route Cache
└─ 否：基础 A*/HPA*
```

## 4.2 2D 图表示

### 4.2.1 栅格图（Grid2D）

- 8 邻接（默认）；4 邻接可选。
- 对角代价 `√2`；禁止穿墙角（`corner_cutting=false`）。
- 格子状态：`walkable` / `blocked` / `cost` / `danger` / `zone`。
- 数据结构：
  - `Uint8Array` 存 walkable/terrain；`Float32Array` 存 cost/danger。
  - 位图 `Uint32Array` 存 walkable（1 bit/tile）。
  - 邻接不显式存；查询时算 8 邻居。

### 4.2.2 路点图（Waypoint2D）

- 节点：POI、咽喉、门、楼梯、区域边界、转角。
- 边：可直达且无遮挡；带 `cost/risk/conf`。
- 适合：稀疏地图、跨区域、经验图。
- 不适合：需要逐格精度的狭窄迷宫。

### 4.2.3 传送图（Portal2D）

- 节点：每张地图的传送点/楼梯/洞口。
- 边：跨图连接；带 `cost/req/one_way/conf`。
- 跨图路线 = 传送图最短路 + 每图内部 A*。

### 4.2.4 可见图（Visibility Graph，2D 可选）

- 节点：起点、终点、多边形障碍的顶点。
- 边：两点连线不穿障碍。
- 适合：自由 2D、多边形障碍、any-angle。
- 不适合：大量小障碍（边数爆炸）。

### 4.2.5 2D 多边形导航（可选，不是当前核心）

- 对可行走区域做 2D 三角化（ear clipping / constrained Delaunay）。
- 三角形邻接图 + A*；路径在三角形内用直线。
- 适合：自由 2D、连续移动；不需要 3D navmesh。
- 工具：`earcut`（ISC）、`poly2tri`（BSD-3）、`cdt2d`（MIT）——以仓库 LICENSE 为准。

## 4.3 A*：精确最短路（默认算法）

### 4.3.1 适用场景

- 小图（≤256×256）默认。
- 任意 cost（地形/危险/偏好）。
- 需要精确最优路径。
- 作为 HPA*/经验图的**正确性基准**。

### 4.3.2 核心公式

```text
f(n) = g(n) + h(n)
g(n) = 从起点到 n 的实际代价
h(n) = 从 n 到终点的启发式估计
```

**启发式**：

- 4 邻接：Manhattan。
- 8 邻接：Octile：
  ```text
  h = (dx + dy) + (√2 - 2) * min(dx, dy)
  ```
- 自由 2D：Euclidean。
- 必须 **admissible**（不高估）且 **consistent**（三角不等式），否则 A* 不保证最优。

### 4.3.3 伪代码

```text
function AStar(start, goal, grid):
  open = MinHeap()
  g[start] = 0
  f[start] = h(start, goal)
  open.push(start, f[start])
  parent = {}
  closed = set()

  while open not empty:
    n = open.pop_min()
    if n == goal: return reconstruct(parent, n)
    if n in closed: continue
    closed.add(n)

    for m in neighbors8(n):
      if not walkable(m): continue
      if corner_cutting(n, m, grid): continue
      tentative = g[n] + move_cost(n, m, grid)
      if tentative < g[m]:
        g[m] = tentative
        parent[m] = n
        f[m] = tentative + h(m, goal)
        open.push(m, f[m])

  return NO_PATH
```

### 4.3.4 代价模型

```text
move_cost(n, m) =
    terrain_cost(m)
  × danger_cost(m)
  × preference_cost(m)
  + turn_penalty(n, m)
```

- `terrain_cost`：道路 1.0、草地 1.2、沙地 1.5、水 2.0。
- `danger_cost`：敌人附近 1.5–3.0；Boss 房 2.0。
- `preference_cost`：玩家偏好/任务要求（少战斗/最快/最安全）。
- `turn_penalty`：可选；让路径少拐弯。
- **不要**把“敌人”当硬障碍；用危险代价，让路线可绕但可穿。

### 4.3.5 平局打破（tie-breaking）

- 默认：`f` 相同，优先 `h` 更小（更接近目标）。
- 需要更直路径：`f` 相同，优先 `g` 更大（更晚展开）。
- 需要更快：`f` 相同，优先 `h` 更小 + 固定方向顺序。
- 不要用随机平局；会导致路径不稳定/缓存命中下降。

### 4.3.6 优化清单

| 优化 | 效果 | 备注 |
|---|---|---|
| 二叉堆 | O(log n) push/pop | 默认 |
| 惰性删除 | 避免 decrease-key | push 重复节点，pop 时跳过 |
| 早期退出 | 到 goal 即返回 | 默认 |
| 双向 A* | 大图/长路径 | 启发式要对称 |
| Weighted A* | 更快、次优 | `f=g+w*h`，w=1.1–2.0 |
| 路径平滑 | 更自然 | LOS 拉直/贝塞尔 |
| 目标包围盒 | 减少展开 | 预计算 goal bounding |
| 缓存 | 重复查询 | Route Cache |

### 4.3.7 复杂度

- 时间：最坏 `O(b^d)`；有良好启发式时接近 `O(d)`。
- 空间：`O(b^d)`（开/闭集）；大图用 HPA*/JPS。
- 2D 256×256 通常 <5ms；1024×1024 可能 50–200ms（取决于障碍）。

## 4.4 JPS / JPS+：均匀代价 2D 栅格的加速

### 4.4.1 适用场景

- 2D 栅格，**均匀代价**（或代价分层少）。
- 8 邻接；禁止穿墙角。
- 大图/长路径；JPS 比 A* 快一个数量级（论文/工程经验）。

### 4.4.2 核心思想

- 路径有大量对称性；很多节点不需要展开。
- 只展开“跳点”（jump point）：遇到障碍/强制邻居/目标方向时。
- 通过“沿方向跳”替代逐格扩展。

### 4.4.3 剪枝规则（直觉版）

- 直线方向：只保留自然邻居；遇到障碍旁边的“强制邻居”才停。
- 对角方向：先尝试直线跳，再尝试对角跳；有强制邻居才停。
- 不允许穿墙角：斜向移动时，两个相邻正交格必须都可走。

### 4.4.4 JPS+（预计算）

- 预计算每个格子沿 8 个方向的“可跳距离”。
- 查询时直接跳到下一个跳点/障碍，减少循环。
- 适合静态地图；内存换速度。

### 4.4.5 不适用

- 非均匀代价（地形代价差异大）→ 用 A*/HPA*。
- 4 邻接 + 复杂代价 → A*。
- 动态障碍频繁 → JPS 预计算失效；用 D* Lite/A*。

### 4.4.6 测试要点

- 与 A* 对比 1000 张随机均匀图：路径代价必须**完全一致**（JPS 最优）。
- 随机 8 邻接 + 禁止穿墙角：路径合法性 100%。
- 性能：JPS 比 A* 快 ≥2×（目标 5–10×）。

## 4.5 HPA*：大图分层

### 4.5.1 适用场景

- 2D 栅格 ≥256×256。
- 静态/半静态地图。
- 需要“快一个数量级、路径接近最优”。

### 4.5.2 构建步骤

1. **分簇**：把地图切成 `C×C` 的 cluster（默认 16×16；可 8/32）。
2. **找入口**：相邻 cluster 边界上可通行的格子 = entrance。
3. **抽象图**：每个 entrance 是抽象节点；同 cluster 内 entrance 之间用内部最短路连边。
4. **预计算**：每个 cluster 内 entrance 两两距离（Dijkstra/BFS）。
5. **查询**：抽象 A* 找 cluster 序列 → 每个 cluster 内细化 → 拼接 → 平滑。
6. **缓存**：抽象边/内部距离缓存；地图变化只重算脏 cluster。

### 4.5.3 伪代码

```text
function BuildHPA(grid, clusterSize):
  clusters = split(grid, clusterSize)
  for each cluster:
    entrances = findEntrances(cluster, neighbors)
    for each pair (a,b) in entrances:
      dist[a][b] = dijkstraInside(cluster, a, b)
  abstract = graph(entrances, interClusterEdges)
  return {clusters, abstract, dist}

function QueryHPA(start, goal):
  s = nearestEntrance(start)
  t = nearestEntrance(goal)
  abstractPath = AStar(abstract, s, t)
  full = []
  for each cluster segment:
    full += dijkstraInside(cluster, segment.from, segment.to)
  full = smooth(full)
  return full
```

### 4.5.4 质量/性能目标

- 相对 A* 的路径代价：≤5%（论文 HPA* 约 1%）。
- 查询速度：≥5× A*（目标 10×）。
- 预处理：1024×1024 地图 ≤5s（单线程；worker 内可 ≤2s）。
- 内存：抽象图 ≤10MB。

### 4.5.5 动态更新

- 障碍变化 → 标记所在 cluster 脏。
- 只重算脏 cluster 的内部距离/入口。
- 抽象图边失效 → 局部更新。
- 不做全图重建。

### 4.5.6 常见坑

1. **入口选太多**：抽象图爆炸；限制每边界入口数量。
2. **cluster 太小**：抽象节点多；16×16 是甜点。
3. **不做平滑**：路径在 cluster 边界出现锯齿。
4. **动态变化全图重建**：卡顿；必须脏 cluster。
5. **忽略对角代价**：抽象距离与实际不一致。

## 4.6 D* Lite：动态障碍重规划

### 4.6.1 适用场景

- 2D 栅格，障碍会变化。
- 已经有路线，变化后需要快速重算。
- 不需要每帧重算；事件驱动。

### 4.6.2 核心思想

- 从目标反向搜索；维护 `g`（实际）和 `rhs`（一步看）。
- 障碍变化时，只更新受影响节点；用优先队列增量修复。
- `km` 处理起点移动。

### 4.6.3 伪代码（简化）

```text
function Initialize(start, goal):
  g[*] = ∞; rhs[*] = ∞
  rhs[goal] = 0
  open.push(goal, key(goal))
  km = 0

function ComputeShortestPath():
  while open.min_key < key(start) or rhs[start] != g[start]:
    u = open.pop_min()
    if g[u] > rhs[u]: g[u] = rhs[u]
    else: g[u] = ∞; update(u)
    for s in predecessors(u): update(s)

function Update(u):
  if u != goal: rhs[u] = min over successors s of (c(u,s) + g[s])
  if u in open: open.remove(u)
  if g[u] != rhs[u]: open.push(u, key(u))

function Key(u):
  return [min(g[u], rhs[u]) + h(start,u) + km, min(g[u], rhs[u])]
```

### 4.6.4 使用规则

- 路线有效时，不调用 D* Lite；只在障碍变化/路线失效时调用。
- 变化批量合并（100ms 窗口）；避免每个敌人移动都重算。
- 重算结果写缓存；旧路线进 LOG。
- 如果变化太大（>20% 地图），直接 A*/HPA* 重算。

### 4.6.5 测试要点

- 与“从零 A*”对比：路径代价一致或 ≤1%。
- 1/10/100 次障碍变化：重算时间线性/亚线性；p95 ≤50ms。
- 动态障碍消失后：路线恢复；0 残留。

## 4.7 Theta*：2D Any-Angle（可选）

### 4.7.1 适用场景

- 自由 2D 或开阔区域；希望路径更平滑。
- 不需要严格“格子对齐”。
- 2D 可见图/多边形障碍。

### 4.7.2 核心思想

- A* 的变体；允许节点直接连到“祖父节点”，如果两点视线可达。
- 路径不限于 8 个方向；更接近真实最短路径。
- 需要 2D 视线检测（Bresenham/supercover）。

### 4.7.3 使用建议

- 默认不用；A* + LOS 平滑已经够。
- 开阔地图/自由 2D 可开启。
- 不要用于狭窄迷宫（视线检测频繁，收益低）。

## 4.8 Dijkstra Map / Flow Field：多单位共享目标

### 4.8.1 适用场景

- 塔防：所有敌人走向核心。
- RTS：一队单位走向同一目标。
- Roguelike：自动探索/最近目标。
- 大量单位、同一目标、需要 O(1) 查询。

### 4.8.2 Dijkstra Map

- 从目标反向做 BFS/Dijkstra，得到每个格子的距离。
- 任意位置“下坡”（找邻居最小值）即到目标。
- 多目标：多源 BFS；权重可叠加（危险/资源）。
- 更新：目标/障碍变化时重算；可增量。

### 4.8.3 Flow Field

- 在距离场上算梯度，每格存一个方向（8 位）。
- 单位每帧只查自己格子的方向，O(1)。
- 适合大量单位；不适合个体差异化目标。

### 4.8.4 更新频率

| 场景 | 频率 | 说明 |
|---|---|---|
| 静态目标/障碍 | 地图变化时 | 一次算好 |
| 动态障碍 | 2–5Hz | 双缓冲；避免每帧 |
| 移动目标 | 5–10Hz | 目标移动时 |
| 大量单位 | 每帧只读 | 不重算 |

### 4.8.5 测试要点

- 距离场与 Dijkstra 一致（0 误差）。
- 任意格子下坡能到目标（100%）。
- 更新 2–5Hz 时，单位不穿墙/不抖动。
- 多目标权重叠加符合预期。

---

## 4.9 经验寻路（Experience Graph）：越走越快

> 这是本文最重要的“非教科书”部分。  
> **经验寻路不是训练神经网络**，而是把“实际走过的路”变成一张带时间/风险/成功率的稀疏图；查询时优先走经验路，经验路不靠谱再退回 A*/HPA*。

### 4.9.1 它解决什么问题

- A* 每次都从零算，重复路线浪费 CPU。
- 玩家/ AI 实际走的路，往往比“几何最短”更安全、更省资源、更符合游戏习惯。
- 纯缓存只能存“完整路线”，一旦起点/终点稍变就失效；经验图可以**局部复用**。

### 4.9.2 数据结构

```json
{
  "node": {
    "id": "N100",
    "map_id": "rpg_m07",
    "pos": [40, 20],
    "kind": "waypoint",
    "conf": 0.9,
    "hits": 12,
    "last_used": 812.0
  },
  "edge": {
    "from": "N100",
    "to": "N101",
    "time": 8.5,
    "risk": 0.1,
    "resource": 0.0,
    "success": 0.95,
    "hits": 12,
    "last_used": 812.0,
    "conf": 0.9,
    "source": "player",
    "tags": ["safe", "shortcut"]
  },
  "case": {
    "id": "RC.home_shop",
    "from": "P0",
    "to": "P1",
    "profile": "safe",
    "landmarks": ["N100", "K1", "N101"],
    "cost": 24.0,
    "risk": 0.1,
    "map_version": 3,
    "var_hash": "abc",
    "created": 800.0,
    "hits": 5,
    "ttl": 600
  }
}
```

### 4.9.3 经验从哪里来

| 来源 | 说明 | 权重 |
|---|---|---|
| **玩家示范** | 记录玩家从 A 到 B 的实际路径；在转角/门/咽喉加节点 | 高 |
| **AI 执行** | 路线执行后，回读实际耗时/是否卡住/是否受伤 | 中 |
| **视觉观测** | 看到 NPC/玩家走出一条路；只作为候选 | 低 |
| **手工标注** | 设计者指定“推荐路线/捷径” | 高 |
| **A* 结果** | 首次没有经验时，用 A* 走一遍，作为冷启动 | 低 |

> **不要**把“敌人位置”写进经验图；经验图只存“路”，不存“局势”。

### 4.9.4 更新公式（在线、可解释、确定性）

```text
time     = 0.8 * time     + 0.2 * observed_time
risk     = 0.9 * risk     + 0.1 * observed_risk
resource = 0.9 * resource + 0.1 * observed_resource
success  = (success * hits + (ok ? 1 : 0)) / (hits + 1)
conf     = min(1, hits / 5)
hits     = hits + 1
last_used = now
```

- `observed_time`：实际行走时间（秒）。
- `observed_risk`：受伤/进入危险区的比例（0–1）。
- `ok`：是否到达/是否卡住。
- 指数平滑让新观测逐渐改变经验，不会被一次异常带偏。
- 所有参数可配置；默认值写 `config.json`。

### 4.9.5 节点/边的生成规则

**节点**：

- 转角（方向变化 > 30°）。
- 门/楼梯/传送点。
- 咽喉/窄路。
- POI/任务点。
- 玩家停留 > 0.5s 的位置。
- 合并距离 < 1 tile 的节点。

**边**：

- 两个节点之间 LOS 可达，且 walkable。
- 记录实际时间/风险/成功率。
- 边是双向的，除非单向（楼梯/传送）。
- 边不跨地图；跨图走传送图。

### 4.9.6 查询流程

```text
1. 取当前快照（BASE+VAR+DYN）。
2. 把 start/goal 连接到最近的 k=3 个经验节点（要求 LOS + walkable）。
3. 在经验图上跑 A*（代价 = time + λ_risk*risk + λ_res*resource - λ_pref*preference）。
4. 同时算一条基础 A*/HPA* 路线（或查缓存）。
5. 比较：
   - 经验路必须通过硬约束（不穿墙、不穿硬障碍）。
   - 经验路代价 ≤ 基础路 × 1.10。
   - 经验路风险 ≤ profile.max_risk。
   - 满足 → 用经验路；否则用基础路。
6. 结果写 RouteCase 缓存。
```

**为什么允许 10% 次优**：

- 经验路可能更安全/更省资源/更符合玩家习惯；10% 是“可接受的绕路”。
- 如果玩家选择“最快” profile，阈值可降到 2%；“安全” profile 可放宽到 20%。

### 4.9.7 冷启动

1. 没有经验图 → 只用基础 A*/HPA*。
2. 第一条路线执行后 → 写入经验边。
3. 重复 3 次以上 → `conf ≥ 0.6`，开始优先经验路。
4. 手工导入 5–10 条常用路线 → 加速冷启动。
5. 经验图为空时，`nav` 仍必须可用（回退基础图）。

### 4.9.8 失效与安全

| 事件 | 动作 |
|---|---|
| BASE 版本变 | 清空经验图（或按 map_id 重建） |
| VAR 激活/停用 | 删除经过受影响区域的边 |
| DYN 硬障碍 | 临时禁用经过该格的边；不删除 |
| 边长期不用（>7 天） | 降权/淘汰 |
| 边成功率 < 0.5 | 标记 `avoid`，不再优先 |
| 经验路穿墙 | 立即删除该边 + 写 LOG `error` |
| 经验路比基础路慢 >10% | 本次不用；记录 `stale` |

**硬规则**：

- 经验图不能覆盖 BASE 的硬障碍。
- 经验图不能绕过 VAR 的封闭区域。
- 经验图不能把“敌人位置”当路。
- 经验图的所有边必须能通过当前快照的 walkable/LOS 校验。

### 4.9.9 伪代码

```text
function LearnFromTraversal(path, observations):
  for each consecutive pair (a,b) in path:
    edge = experience.getOrCreate(a, b)
    edge.time = 0.8 * edge.time + 0.2 * observations.time(a,b)
    edge.risk = 0.9 * edge.risk + 0.1 * observations.risk(a,b)
    edge.success = (edge.success * edge.hits + (observations.ok ? 1 : 0)) / (edge.hits + 1)
    edge.hits += 1
    edge.conf = min(1, edge.hits / 5)
  addNodesAtTurns(path)
  pruneLowUseEdges()

function RouteWithExperience(start, goal, snapshot, profile):
  base = baseRoute(start, goal, snapshot, profile)   // A*/HPA* or cache
  if experience.isEmpty(): return base

  s = connectToNearest(start, experience, k=3)
  t = connectToNearest(goal, experience, k=3)
  if s == null or t == null: return base

  exp = astar(experience, s, t, cost=profile.cost)
  if exp == null: return base
  if not validate(exp, snapshot): return base
  if exp.cost > base.cost * profile.experienceTolerance: return base
  if exp.risk > profile.maxRisk: return base
  return exp
```

### 4.9.10 经验寻路 vs 其他方案

| 方案 | 数据 | 优点 | 缺点 | 适用 |
|---|---|---|---|---|
| **A*** | 栅格 | 精确、通用 | 每次都算 | 小图/基准 |
| **HPA*** | 分簇 | 大图快 | 预处理、动态弱 | 大图 |
| **Route Cache** | 完整路线 | O(1) | 起点/终点稍变就失效 | 重复完全相同的查询 |
| **Experience Graph** | 稀疏路网 | 局部复用、可解释、越走越快 | 冷启动、需要校验 | 重复路线/玩家习惯 |
| **Dijkstra Map** | 距离场 | 多单位 O(1) | 只适合固定目标 | TD/RTS |
| **Flow Field** | 方向场 | 大量单位 | 个体差异弱 | RTS 人群 |
| **Neural/RL** | 模型 | 可学习复杂策略 | 不可解释、训练成本高 | 研究/后期 |

> **本工程默认：A*/HPA* 保底，Experience Graph 加速，Route Cache 兜底。**  
> 不把神经网络寻路作为当前依赖；经验图 + 经典算法是主线。

### 4.9.11 经验寻路测试计划（含允许误差）

> 当前落地（2026-11-12）：已实现 `src/nav/experience.ts` 与 `src/map/experience-store.ts`（节点/边/RouteCase、转角采样、指数平滑、profile 容差、失效/剪枝、`maps/<id>/nav/experience.json`）。E-01（冷启动回退）、E-02（重复学习）、E-04（容差）、E-05（0 穿墙，靠 `segmentClear`）、E-06（BASE 变化清空）、E-07（DYN/VAR 阻挡剪枝）已有单测（`/MAP/tests/nav-experience.test.ts`、`/MAP/tests/cli-nav.test.ts`）；E-03/E-08/E-09/E-10 尚未做规模与性能验证。

| 编号 | 测试 | 方法 | 通过标准（允许误差） |
|---|---|---|---|
| E-01 | 冷启动 | 空经验图 | 100% 回退基础路 |
| E-02 | 学习 | 重复 20 次同路线 | 第 20 次查询命中经验边 ≥80% |
| E-03 | 成功率 | 100 条经验路 | ≥99% 到达 |
| E-04 | 最优性 | 对比基础 A* | 代价 ≤110%（安全 profile 可 120%） |
| E-05 | 穿墙 | 1000 条 | 0 穿墙 |
| E-06 | 失效 | BASE 版本变 | 100% 清空/重建 |
| E-07 | 动态障碍 | 10 次变化 | 100% 避开硬障碍 |
| E-08 | 速度 | 重复查询 | 比 A* 快 ≥2×（目标 5×） |
| E-09 | 误学习 | 故意注入坏边 | 校验能拒绝；0 采纳 |
| E-10 | 长期 | 7 天模拟 | 低使用边淘汰；内存 ≤50MB |

## 4.9B 横版/平台跳跃寻路（全量核心）

### 4.9B.1 图结构

- **平台节点**：一段可站立地面（多边形/矩形）。
- **边**：
  - `walk`：同平台左右移动。
  - `jump`：起跳→落点；带 `dx/dy/clearance/requires/duration`。
  - `drop`：从单向平台下落。
  - `climb`：梯子/藤蔓。
  - `dash/wall_jump/glide/grapple`：能力边。
  - `moving_platform`：时间窗边。
- **代价**：时间 + 风险 + 能力消耗 + 等待时间。

### 4.9B.2 跳跃链接 schema

```json
{
  "from": "PLAT_12",
  "to": "PLAT_18",
  "type": "jump",
  "dx": 3.5, "dy": 2.0,
  "maxJumpHeight": 2.2,
  "maxJumpDistance": 4.0,
  "duration": 0.55,
  "clearance": 1.0,
  "requires": ["jump"],
  "one_way": false,
  "confidence": 0.92,
  "source": "ai_test",
  "observed_at": 812.0
}
```

### 4.9B.3 AI 规划 + 外部反射层执行 + screen-eyes 反馈

用户已确认：**键鼠输入由外部反射层提供；截图复用 screen-eyes；地图插件只规划/记录/校验。**

流程：

```text
1. 地图插件选择一个安全平台/测试点，生成 test plan（短按/长按/方向）。
2. 地图插件调 ReflexAdapter.execute({kind:"jump_test", ...})；外部反射层发键鼠。
3. screen-eyes 捕获帧；地图插件读帧（CaptureAdapter）。
4. 视觉/几何测：起跳点、最高点、落点、撞顶、落地。
5. 地图插件记录 maxJumpHeight/maxJumpDistance/duration/clearance。
6. 多次采样 → 中位数/置信区间；写 jump_links 候选。
7. 自动验证：A→B 实际可达；失败则降低 conf/标记。
8. 写 BASE(draft)/VAR + LOG `ai_test`；BASE completed 后只写 VAR。
```

**安全**：

- 始终允许自动测试，但只用于单机/离线环境；不注入游戏、不读内存。
- 外部反射层负责安全区、限速、超时、急停；地图插件不直接发键鼠。
- 不自动进入危险区域；测试点必须 `safe` 或人工指定。

### 4.9B.4 寻路规则

- 不能只按水平距离判断；必须满足 `dx/dy/clearance/requires`。
- 单向平台：有向边；从下往上可穿，从上往下可落。
- 移动平台：时间窗图；错过窗口要等待下一周期。
- 不可达：返回 `NO_JUMP` + 缺的能力/距离/高度。
- 多角色：每个角色有 `movementProfile`（跳高/跳远/冲刺），同一地图不同边可用性不同。

### 4.9B.5 测试（含允许误差）

| 测试 | 通过标准 |
|---|---|
| 跳跃链接合法性 | 100% 满足 dx/dy/clearance/requires |
| AI 试跳参数 | 跳高/跳远误差 ≤10%；落地判定 ≥98% |
| 路径成功率 | ≥99%（训练场） |
| 单向平台 | 100% 方向正确 |
| 移动平台 | 等待/通过 100% 正确 |
| 不可达 | 100% 返回原因 |
| 穿墙 | 0 |

## 4.9C 网格第一人称/点击式交互

### 4.9C.1 网格第一人称

- 状态：`(cell, facing)`；移动：前进/后退/转向。
- 地图：`grid2d` + `wall/door/event`。
- 交互：从角色朝向发 2D 射线，命中 `door/event/NPC/hotspot`。
- 寻路：格子图 A*；转向代价可配置。
- 视觉：第一人称画面只用于“看”，地图仍是 2D 网格。

### 4.9C.2 点击式第一人称/点击式冒险

- 地图：`graph2d`（房间/场景）或 `grid2d` + `hotspot`。
- 交互：鼠标点击 hotspot；动词 `look/talk/use/take/open/combine`。
- 条件：物品/flag/任务/时间；不满足返回 `LOCKED` + 缺什么。
- 导航：图最短路/房间跳转；需要走位时叠加 `grid2d`。
- 输出：`INTERACT` 段（hotspot/动词/条件），不是纯坐标。

### 4.9C.3 交互点 schema

```json
{
  "id": "H12",
  "map_id": "rpg_m07",
  "kind": "hotspot",
  "pos": [12, 8],
  "shape": {"type": "rect", "x": 12, "y": 8, "w": 2, "h": 2},
  "verbs": ["look", "use", "talk"],
  "requires": [{"item": "key_brass"}],
  "result": {"op": "open", "target": "door_3"},
  "view": "point_click",
  "confidence": 0.95
}
```

### 4.9C.4 测试

| 测试 | 通过标准 |
|---|---|
| 射线命中 | 100% 命中预期 door/event/hotspot |
| 朝向 | 转向后命中正确 |
| 点击 hotspot | 100% 命中；不穿透 UI |
| 条件 | 100% 正确；缺条件有原因 |
| 图导航 | 100% 到达；无死锁 |
| 跨视角 | 俯视/第一人称查询一致 |

## 4.9D 沙盒/车道

### 4.9D.1 沙盒

- `grid2d` chunked（64×64）；永久修改 VAR(save)、瞬时 DYN。
- 导航：分块 A*/HPA*；只重算脏 chunk。
- 可破坏/建造：更新 walkable/cost/jump/lane；失效相关缓存。
- 流体：只作为 passability/危险层；不要求全物理仿真（除非游戏适配器提供）。

### 4.9D.2 车道/赛道

- `lane2d`：lane + waypoint + 宽度 + 方向 + 连接。
- 导航：车道图最短路/波次路径；局部 ORCA。
- 多单位：Flow Field/ORCA；不强行用栅格 A*。

## 4.10 多单位寻路（全量核心）

> 用户已确认：**CBS + ORCA 都进核心**。  
> 先解释两个缩写，再给组合方案。

### 4.10.0 两个缩写是什么

| 缩写 | 全称 | 解决什么 | 不解决什么 | 复杂度 | 适用 |
|---|---|---|---|---|---|
| **CBS** | Conflict-Based Search（冲突基搜索） | **全局**多智能体无碰撞路径：高层按冲突分裂，低层给单个 agent 跑 A* | 不负责局部平滑/物理避让；不是实时 60Hz | 最坏指数；≤8 单位实用 | 小队精确走位、护送、狭窄通道 |
| **ORCA** | Optimal Reciprocal Collision Avoidance（最优互惠避障） | **局部**避让：每个单位用速度障碍 + 互惠假设，实时选速度 | 不解决“从 A 到 B”的全局路径；可能死锁 | 每单位每帧线性规划；O(n) | 人群、RTS 单位、实时移动 |

**一句话**：

- **CBS = 全局无碰撞的“排班表”**；**ORCA = 局部不撞人的“刹车/转向”**。
- 组合：**HPA*/A* 给全局路线 → CBS 给小队排冲突 → ORCA 做每帧避让 → Flow Field 给大群共享目标**。

### 4.10.1 何时需要

- RTS 一队单位、护送 NPC、塔防大量敌人。
- 单位之间不能重叠/不能互相阻挡。

### 4.10.2 方案对比

| 方案 | 适用 | 优点 | 缺点 |
|---|---|---|---|
| **Flow Field** | 大量单位同目标 | O(1)/单位 | 个体差异弱 |
| **ORCA/RVO2** | 局部避让 | 实时、平滑 | 不解决全局路径 |
| **CBS** | 小队精确无碰撞 | 最优 | 指数复杂度，≤8 单位 |
| **优先级规划** | 中队 | 简单 | 可能死锁 |
| **A* + 局部避让** | 大多数游戏 | 简单、够用 | 不保证无碰撞 |

### 4.10.3 推荐组合

```text
全局：HPA*/A* 给每个单位/队伍一条路径
局部：ORCA/RVO2 做 10–20Hz 避让
人群：Flow Field 共享目标
精确小队：CBS（≤8 单位）或优先级规划
```

### 4.10.4 2D ORCA 要点

- 每个单位是 2D 圆（半径 r）。
- 速度障碍 + 互惠避让；每帧解一个线性规划。
- 时间视野 2–5s；最大速度/加速度约束。
- 10–20Hz；不要每帧 60Hz。
- 死锁：加随机扰动/优先级/等待超时。

### 4.10.4b CBS 要点

- 高层：冲突树；每个节点是一组约束（agent i 在 t 时刻不能在某格/边）。
- 低层：带约束的单 agent A*。
- 冲突类型：顶点冲突（同格）、边冲突（互换）、跟随冲突。
- 成本：sum-of-cost / makespan；可选。
- 限制：≤8 单位；超过则用优先级规划/ORCA/Flow Field。
- 死锁：CBS 本身无碰撞；但执行层仍需 ORCA/等待策略。

### 4.10.5 测试

- 碰撞率 ≤1%（ORCA）；CBS 0 碰撞。
- 死锁率 ≤1%（60s 内）。
- 平均速度 ≥70% 自由速度。
- 不穿墙 100%。
- CBS 8 单位以内成功率 ≥95%；超时降级优先级规划。

## 4.11 跨地图路线（2D 传送图）

### 4.11.1 图结构

```json
{
  "portal": {
    "id": "X2",
    "map_id": "rpg_m07",
    "pos": [60, 4],
    "to": { "map_id": "rpg_m12", "portal_id": "X1" },
    "cost": 2.0,
    "req": { "quest": "Q12", "state": "done" },
    "one_way": false,
    "conf": 0.9
  }
}
```

### 4.11.2 查询

```text
1. 传送图 Dijkstra/A*：找到 map 序列。
2. 每张图内 A*：from → portal、portal → portal、portal → to。
3. 合并：legs + total cost/risk/eta。
4. 条件不满足 → UNREACHABLE + 缺什么。
```

### 4.11.3 规则

- **楼层=地图**：楼梯/电梯/洞口都是普通 portal 边；不设 `floor_id`；跨层就是跨图。
- 跨图必须显式 `map_id`；同名 POI 不自动匹配。
- 传送边带条件/单向/代价；条件不满足不能走。
- 跨图路线缓存键包含所有经过地图的版本。
- 地图切换后，当前图缓存保留；跨图缓存失效。

## 4.12 路线输出格式（给 AI 的）

### 4.12.1 默认：地标级

```text
R r_8f2a: P1 → K1 12s → K2 8s → P9 4s | total 24s | risk .1 | conf .9
ALT: via K3 +6s risk .0
```

**Token 估算**：约 35–50 token（中文/英文混合）。

### 4.12.2 完整折线（只放 meta，不给模型）

```json
{
  "route_id": "r_8f2a",
  "landmarks": ["P1", "K1", "K2", "P9"],
  "cost": 24.0,
  "risk": 0.1,
  "eta": 24,
  "conf": 0.9,
  "path": {
    "format": "rle-dir",
    "start": [12, 8],
    "moves": ["E", 8, "SE", 4, "S", 6],
    "tiles": 36
  },
  "alt": { "via": "K3", "cost": 30.0, "risk": 0.0 }
}
```

**压缩**：

- 方向 + 步数（RLE）；比逐格坐标小 10–50×。
- 需要逐格时再解压；默认不解压给模型。
- `meta.path` 可给 UI/调试；`text` 只给地标。

### 4.12.3 路线文本规则

1. 只写地标/区域，不写每一格。
2. 每段带时间；总代价/风险/置信度。
3. 备选只给 1 条，最多 2 条。
4. 未知/过期标 `?`；不可达给原因。
5. 不超过 80 token（中文约 120 字）。

## 4.13 AI 快捷通道（Fast Path）

### 4.13.1 四层快捷

| 层 | 命中条件 | 返回 | 延迟 |
|---|---|---|---|
| **L0 答案缓存** | 同一会话、同一问题、DYN 未变 | `SAME` + 上次答案 | <0.1ms |
| **L1 命名路线** | `route_named("home_shop")` | 预计算路线 | <0.5ms |
| **L2 路线缓存** | 相同 `route_key` | 缓存路线 | <0.5ms |
| **L3 预计算距离** | POI 两两查询 | 距离矩阵 | <0.2ms |
| **L4 实时计算** | 以上都 miss | A*/HPA* | 5–50ms |

### 4.13.2 命名路线（Route Macro）

在 BASE 的 `derived.routes` 里预置：

```json
{ "id": "R.home_shop", "from": "P0", "to": "P1", "landmarks": ["K1","K2"], "time": 24, "risk": 0.1 }
```

AI 调用：

```js
nav({ op: "route_named", name: "home_shop" })
```

返回：

```text
R home_shop: P0 → K1 12s → K2 8s → P1 4s | 24s | risk .1
```

**收益**：AI 不用给坐标/ID，少 20–40 token；插件 O(1) 返回。

### 4.13.3 意图路由（Intent Router）

把自然语言映射到结构化查询：

| 用户/AI 说法 | 路由 |
|---|---|
| “去铁匠铺” | `route_named("home_shop")` 或 `nearest(kind=shop)` |
| “最近的矿” | `nearest(kind=resource, k=1)` |
| “这条路通吗” | `reach(from, to)` |
| “附近有敌人吗” | `near(kind=enemy, radius=8)` |
| “哪里能建塔” | `near(kind=slot, radius=6)` |
| “这个坑能跳吗” | `jump(from, to, abilities)` |
| “这里能交互吗” | `interact(at, verbs)` |
| “这条车道怎么走” | `lane(from, to)` |
| “铁匠铺在哪” | `search(q="铁匠铺")` → `near/nearest` |
| “为什么走这条” | `nav({op:"why", route_id})` |
| “这个记忆包有什么” | `map({op:"pack_info"})` |

**规则**：

- 置信度 ≥0.8 → 直接执行；0.5–0.8 → 返回候选让 AI 选；<0.5 → 返回 `AMBIGUOUS` + 选项。
- 不猜游戏专有名词；用 `aliases` 表匹配。

### 4.13.4 答案缓存

- 键：`(map_id, base_version, var_hash, dyn_epoch, query_hash)`。
- DYN 未变 + 同一查询 → 返回 `SAME`（2 token）。
- DYN 变了 → 只返回增量（`delta`），不重发全路线。
- TTL：5–30s；避免“世界变了还返回旧答案”。

### 4.13.5 本地自动决策（不花 token）

以下情况插件可以直接决定，不需要问 AI：

- 只有一个可达目标。
- 最近资源唯一，且路径风险低于阈值。
- 当前路线仍然有效（DYN 未变）。
- 对话中 AI 已指定“一直去 X”。

插件只在“多目标/高风险/任务冲突”时把选择权交给 AI。

## 4.14 寻路刷新率与调度

| 任务 | 频率 | 线程 | 说明 |
|---|---|---|---|
| 静态导航图构建 | 地图加载时 | worker | 一次 |
| HPA* 预处理 | 地图加载时 | worker | 一次 |
| 常规 route | 按需 0.2–1Hz | worker | AI 查询 |
| DYN 更新 | 2–10Hz | 写 worker | 批量 |
| D* Lite 重规划 | 事件驱动 | worker | 障碍变化 |
| Flow Field 更新 | 2–5Hz | worker | 双缓冲 |
| ORCA 局部避让 | 10–20Hz | 主循环/worker | 不是每帧 60Hz |
| Route Cache 清理 | 60s | 主线程 | 轻量 |
| TTL 扫描 | 2Hz | worker | 批量 |

**原则**：

- 不让寻路阻塞主线程 >16ms。
- 批量合并 DYN 变化；不要每个敌人移动都重算。
- 路线失效是“标记”，不是“立即重算”；等下一次查询再算。
- 大图重算超时（>200ms）→ 先用缓存/旧路线，后台重算。

## 4.15 导航系统测试计划（含允许误差）

### 4.15.1 正确性

| 编号 | 测试 | 方法 | 通过标准（允许误差） |
|---|---|---|---|
| N-01 | A* vs Dijkstra | 1000 张随机 2D 图 | 代价 100% 一致 |
| N-02 | 路径合法性 | 10000 条 | 0 穿墙/0 越界 |
| N-03 | 8 邻接代价 | 对角 √2 | 误差 0 |
| N-04 | 禁止穿墙角 | 随机墙角 | 0 斜穿 |
| N-05 | JPS vs A* | 1000 张均匀图 | 代价 100% 一致 |
| N-06 | HPA* vs A* | 100 张 1024×1024 | 代价 ≤105% |
| N-07 | D* Lite vs A* | 100 次障碍变化 | 代价 ≤101% |
| N-08 | Theta* | 开阔地图 | 路径长度 ≤ A* 网格路径 |
| N-09 | 经验图 | 100 条 | 成功率 ≥99%；代价 ≤110% |
| N-10 | 跨图 | 20 组 | 100% 正确；条件不满足 100% 拒绝 |
| N-11 | 横版 jump link | 1000 条 | 100% 合法；参数误差 ≤10% |
| N-12 | 单向/梯子/移动平台 | 100 组 | 100% 正确 |
| N-13 | 第一人称射线 | 1000 次 | 100% 命中 |
| N-14 | 点击式 hotspot | 1000 次 | 100% 命中/条件正确 |
| N-15 | 沙盒 chunk | 1 tile 修改 | 只重算 1 chunk |
| N-16 | 车道图 | 100 条 | 100% 到达 |

### 4.15.2 性能

| 编号 | 测试 | 通过标准（允许误差） |
|---|---|---|
| P-01 | 256×256 A* | p95 ≤5ms；p99 ≤10ms |
| P-02 | 512×512 A* | p95 ≤20ms；p99 ≤40ms |
| P-03 | 1024×1024 HPA* | p95 ≤20ms；p99 ≤40ms |
| P-04 | JPS 256×256 | p95 ≤2ms |
| P-05 | D* Lite 重规划 | p95 ≤50ms |
| P-06 | 缓存命中 | p95 ≤0.5ms |
| P-07 | 命名路线 | p95 ≤0.5ms |
| P-08 | 距离矩阵 | p95 ≤0.2ms |
| P-09 | 100 并发查询 | 0 超时；p95 ≤2× 单查询 |
| P-10 | 内存 | ≤200MB（1024×1024 + 经验图） |

### 4.15.3 动态/鲁棒性

| 编号 | 测试 | 通过标准（允许误差） |
|---|---|---|
| R-01 | 1/10/100 障碍变化 | 重算成功 100%；p95 ≤50ms |
| R-02 | 障碍消失 | 路线恢复；0 残留 |
| R-03 | 地图切换 | 缓存隔离；0 串图 |
| R-04 | 分辨率变化 | 坐标误差 ≤1 tile 或返回校准错误 |
| R-05 | 不连通 | 返回 NO_PATH + 区域 ID；0 假路线 |
| R-06 | 随机模糊测试 | 10000 次；0 崩溃/0 死循环 |
| R-07 | 2h soak | 0 泄漏；错误率 ≤0.1% |

## 4.16 参考实现（2D）

| 项目 | 用途 | 地址/备注 |
|---|---|---|
| PathFinding.js | A*/JPS/可视化参考 | https://github.com/qiao/PathFinding.js |
| python-pathfinding | Python A*/Dijkstra/BFS | https://github.com/brean/python-pathfinding |
| Rust `pathfinding` | Rust A*/Dijkstra | https://github.com/samueltardieu/pathfinding |
| HPA* 参考实现 | 分簇/抽象图 | https://github.com/hugoscurti/hierarchical-pathfinding |
| RVO2 | 2D ORCA | https://github.com/snape/RVO2 |
| CBS 参考 | 多智能体 | https://github.com/atb033/multi_agent_path_planning |
| Moving AI 基准 | 2D 地图/场景 | https://movingai.com/benchmarks/ |
| Red Blob Games | A*/启发式/可视化 | https://www.redblobgames.com/pathfinding/a-star/introduction.html |

> 这些是“参考/对照”，不是直接依赖；核心 A*/HPA*/经验图建议自写，便于控制 2D 代价模型和缓存。

## 4.17 2D 边界（唯一不做的）

- 不做 3D navmesh/体素/高度图。
- 不做 Recast/Detour 作为核心依赖（它们是 3D 导航网格工具集）。
- 不做飞行/游泳/攀爬的三维路径。
- 不做 3D 视线/3D 掩体。
- 不做 3D 场景图/4D 时空图。

> **注意**：横版跳跃、单向平台、梯子、移动平台、第一人称网格、点击式交互、沙盒、车道、CBS/ORCA **都在范围内**；不要把它们误列为“不做”。

---

# 5. 存储与缓存优化

> 目标：**地图数据永远不进入上下文；查询在毫秒级；写不阻塞读；缓存不返回过期答案。**

## 5.0 存储/坐标方案决策（先看结论）

> 详细对比（6 种存储 × 8 种坐标、优缺点、性能预估、参考链接）见：  
> `C:\Users\15689\.opencode\plan\dsh-map-storage-coordinate-options.md`

### 5.0.1 六种存储方案速览

| 方案 | 一句话 | 优点 | 缺点 | 适合 |
|---|---|---|---|---|
| **A 混合** | JSON 清单 + bitboard/RLE + SQLite DYN | 可读/diff、加载快、事务/索引、全 2D | 多格式/一致性/代码量 | **本工程选它** |
| B 纯 SQLite | 全部表化 | 事务/索引/空间查询最强 | BASE diff/人工编辑弱、迁移复杂 | 动态沙盒/多实体 |
| C 文件二进制 | FlatBuffers/Protobuf | 加载最快/零拷贝/易分发 | 不可读、并发写弱、动态更新难 | 静态/只读地图包 |
| D 图数据库 | Kuzu/Neo4j + 瓦片 | 图查询/经验图/交互图最自然 | 依赖重、密集瓦片不擅长 | 交互图/经验图（可选图层） |
| E 文档 DB | PouchDB/LokiDB | 灵活/离线同步 | 空间/瓦片查询弱 | 小地图/原型 |
| F 嵌入式 KV | LMDB/RocksDB | 读极快/紧凑 | 无 SQL/索引、写并发弱 | 读多写少/超大地图 |

**决策**：**A 混合**，Store 接口抽象；B/C/D 作为可替换后端/图图层保留。理由：

- 人工导入优先 → BASE 必须可读、可 diff。
- 全 2D（含沙盒）→ 需要 chunk + 动态写 + 索引。
- AI 优先 → 查询接口统一：`loadBase/queryNear/route`；坐标在 canonical 层统一。
- 长期维护 → 不让某一种存储锁死工具层。

### 5.0.2 八种坐标速览

| 坐标 | 一句话 | 优点 | 缺点 | 适合 |
|---|---|---|---|---|
| `grid2d` | 方形瓦片整数 | 简单/快/JPS/HPA* | 连续移动量化 | 俯视/塔防/RTS |
| `world2d` | 连续浮点 | 精确/平滑 | 碰撞/寻路复杂 | 横版/自由 2D |
| `isometric2d` | 等距瓦片 | RTS/ARPG 视角 | 变换/拾取/排序 | 等距 RTS/ARPG |
| `hex2d` | 六边形 | 六方向/无对角歧义 | 工具少/数学多 | 六边形战棋 |
| `normalized2d` | 0–1 | 分辨率无关 | 不适合寻路 | UI/overlay |
| `graph2d` | 节点/边 | 点击式/交互图 | 无自由移动 | 解谜/冒险 |
| `lane2d` | 车道/样条 | MOBA/TD/竞速 | 不通用 | 车道类 |
| `hybrid` | canonical + derived | 一张图多视角 | 变换/校验复杂 | **本工程选它** |

**决策**：**hybrid**；每张地图声明一个 canonical（由 `profile` 决定），其他坐标都是 derived；查询结果带坐标类型；Map Card 默认 canonical。

### 5.0.3 AI 优先的存储/坐标要求

1. **AI 只面对 canonical**：不让模型在 grid/world/iso/hex 之间换算。
2. **ID 稳定**：AI 只引用 ID，不引用屏幕坐标。
3. **查询统一**：`map/nav` 工具内部处理存储/坐标差异。
4. **可审计**：AI 自动写入带 `source/conf/version`；人工可纠正。
5. **可回滚**：BASE/VAR 版本化；DYN 有 TTL；LOG 可回放。

## 5.1 存储分层

| 层 | 介质 | 内容 | 延迟 | 生命周期 |
|---|---|---|---|---|
| **L0 热** | 进程内存 | WorldSnapshot、NavGraph、热路线、距离场 | ns–µs | 会话 |
| **L1 温** | SQLite WAL | DYN、Route Cache、Card Cache、索引 | µs–ms | 对局/数天 |
| **L2 冷** | 文件 | BASE JSON、bitboard、RLE、LOG、VAR | ms | 版本/长期 |
| **L3 归档** | 压缩文件 | 旧 LOG、旧对局、旧版本 | 10ms+ | 月/年 |

**规则**：

- 查询只读 L0；L0 miss 才读 L1/L2。
- 写入只写 L1/L2；L0 通过版本失效重建。
- 不在查询路径做压缩/解压大文件。

## 5.2 SQLite schema（核心表）

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

-- 地图元数据
CREATE TABLE IF NOT EXISTS maps (
  map_id TEXT PRIMARY KEY,
  game TEXT NOT NULL,
  name TEXT NOT NULL,
  base_version INTEGER NOT NULL,
  base_hash TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',   -- draft|completed
  freeze_hash TEXT,
  updated_at REAL NOT NULL
);

-- 地图分块（默认 64×64）
CREATE TABLE IF NOT EXISTS map_chunks (
  map_id TEXT NOT NULL,
  cx INTEGER NOT NULL,
  cy INTEGER NOT NULL,
  version INTEGER NOT NULL,
  path TEXT NOT NULL,
  hash TEXT NOT NULL,
  dirty INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (map_id, cx, cy)
);

-- DYN 事实
CREATE TABLE IF NOT EXISTS dyn_facts (
  id TEXT NOT NULL,
  map_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  x REAL, y REAL,
  zone TEXT,
  state TEXT NOT NULL,
  owner TEXT,
  observed_at REAL NOT NULL,
  last_seen REAL NOT NULL,
  updated_at REAL NOT NULL,
  conf REAL NOT NULL,
  ttl REAL NOT NULL,
  scope TEXT NOT NULL,
  source TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload TEXT,
  PRIMARY KEY (id, map_id)
);

-- DYN 冲突
CREATE TABLE IF NOT EXISTS dyn_conflicts (
  conflict_id INTEGER PRIMARY KEY AUTOINCREMENT,
  map_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  field TEXT NOT NULL,
  values_json TEXT NOT NULL,
  resolution TEXT,
  resolved_value TEXT,
  created_at REAL NOT NULL
);

-- 路线缓存
CREATE TABLE IF NOT EXISTS route_cache (
  key TEXT PRIMARY KEY,
  map_id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  profile TEXT NOT NULL,
  route_json TEXT NOT NULL,
  cost REAL NOT NULL,
  risk REAL NOT NULL,
  created_at REAL NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0
);

-- 卡片缓存
CREATE TABLE IF NOT EXISTS card_cache (
  key TEXT PRIMARY KEY,
  map_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  text TEXT NOT NULL,
  tokens INTEGER,
  created_at REAL NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0
);

-- 经验图
CREATE TABLE IF NOT EXISTS exp_nodes (
  id TEXT PRIMARY KEY,
  map_id TEXT NOT NULL,
  x REAL NOT NULL,
  y REAL NOT NULL,
  kind TEXT,
  conf REAL DEFAULT 0,
  hits INTEGER DEFAULT 0,
  last_used REAL
);
CREATE TABLE IF NOT EXISTS exp_edges (
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  map_id TEXT NOT NULL,
  time REAL NOT NULL,
  risk REAL NOT NULL,
  resource REAL DEFAULT 0,
  success REAL DEFAULT 1,
  hits INTEGER DEFAULT 0,
  conf REAL DEFAULT 0,
  source TEXT,
  last_used REAL,
  PRIMARY KEY (from_id, to_id, map_id)
);

-- LOG 索引（可选；正文在 JSONL）
CREATE TABLE IF NOT EXISTS log_index (
  seq INTEGER PRIMARY KEY,
  t REAL NOT NULL,
  type TEXT NOT NULL,
  map_id TEXT,
  entity_id TEXT,
  file TEXT NOT NULL,
  offset INTEGER NOT NULL
);

-- 空间索引（DYN 附近查询）
-- R*Tree 的第一列是整数 rowid；text id 需要一张映射表。
CREATE TABLE IF NOT EXISTS dyn_geo (
  rowid INTEGER PRIMARY KEY,
  map_id TEXT NOT NULL,
  fact_id TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS dyn_rtree USING rtree(
  id, minx, maxx, miny, maxy
);
```

### 5.2.1 索引

```sql
CREATE INDEX IF NOT EXISTS idx_dyn_map_kind ON dyn_facts(map_id, kind);
CREATE INDEX IF NOT EXISTS idx_dyn_zone ON dyn_facts(map_id, zone);
CREATE INDEX IF NOT EXISTS idx_dyn_seen ON dyn_facts(last_seen);
CREATE INDEX IF NOT EXISTS idx_dyn_updated ON dyn_facts(updated_at);
CREATE INDEX IF NOT EXISTS idx_route_map ON route_cache(map_id);
CREATE INDEX IF NOT EXISTS idx_exp_map ON exp_edges(map_id);
CREATE INDEX IF NOT EXISTS idx_log_t ON log_index(t);
CREATE INDEX IF NOT EXISTS idx_log_type ON log_index(type);
```

### 5.2.2 R*Tree 使用

- R*Tree 的第一列是整数 `rowid`；`dyn_facts.id` 是 text，所以用 `dyn_geo` 做映射（`rowid ↔ map_id + fact_id`）。
- 查询：先 R*Tree 粗筛 `rowid` → 关联 `dyn_geo`/`dyn_facts` → 精算距离。
- 写入/更新/删除要和 `dyn_facts`、`dyn_geo`、`dyn_rtree` 在同一个事务里同步。
- **当前更推荐均匀网格索引**（cell size = 4–8 tiles）：实现简单、无 rowid 映射、查询够快；R*Tree 作为可选优化。

### 5.2.3 FTS5（可选）

- 只用于 POI 名称/别名搜索；不用于大地图。
- 表：`poi_fts(name, aliases, map_id, id)`。
- 查询：“铁匠铺” → `P1`。
- 注意：中文分词用 trigram/unicode61；测试命中率。

## 5.3 二进制格式

### 5.3.1 walkable bitboard

- 1 bit/tile；`Uint32Array`；行对齐。
- 1024×1024 = 1,048,576 bits = 128KB。
- 优点：加载快、内存小、位运算快。
- 缺点：不支持多值；地形/代价另存。

### 5.3.2 terrain RLE

- 行程编码：`[value, runLength]`。
- 适合大片同质地地形；1024×1024 通常 <100KB。
- 解压到 `Uint8Array` 供查询。

### 5.3.3 FlatBuffers/Protobuf（可选）

- 用于跨进程/跨语言传输 NavGraph/Route。
- FlatBuffers 零拷贝；Protobuf 更通用。
- 可以先用 JSON；性能不够再换 FlatBuffers/Protobuf。

### 5.3.4 压缩

- LOG：zstd（压缩率 5–10×）。
- BASE 二进制：zstd（按需）。
- 缓存：不压缩（要快）。

## 5.4 缓存分层

| 缓存 | 内容 | 容量 | 淘汰 | TTL |
|---|---|---|---|---|
| **Snapshot Cache** | 当前 WorldSnapshot | 1–2 | 版本失效 | 会话 |
| **NavGraph Cache** | 当前 2D 图 | 1 | 版本失效 | 会话 |
| **Route Cache** | 完整路线 | 10k | TinyLFU | 10min |
| **Card Cache** | 地图卡/区域卡 | 1k | LRU | 30s |
| **Answer Cache** | 最近答案 | 100 | LRU | 5s |
| **Distance Field Cache** | Dijkstra Map | 50 | LRU | 版本 |
| **Experience Cache** | 经验图 | 1 | 版本失效 | 会话 |
| **JumpLink Cache** | 横版跳/爬/冲 | 10k | TinyLFU | 版本/DYN |
| **Interaction Cache** | hotspot/动词/条件 | 5k | LRU | 30s |
| **Lane Cache** | 车道/波次 | 1k | LRU | 版本 |

### 5.4.1 缓存键

```text
route_key  = sha1(map_id | base_version | var_hash | dyn_epoch | from | to | profile | algorithm)
card_key   = sha1(map_id | base_version | var_hash | dyn_epoch | scope | region | focus)
answer_key = sha1(session | query_norm | dyn_epoch)
field_key  = sha1(map_id | base_version | var_hash | goal | profile)
jump_key   = sha1(map_id | base_version | var_hash | from | to | abilities)
inter_key  = sha1(map_id | base_version | var_hash | dyn_epoch | at | verbs)
lane_key   = sha1(map_id | base_version | var_hash | from | to | lane)
```

### 5.4.2 缓存命中率目标

| 场景 | 目标 |
|---|---|
| 重复同路线 | ≥90% |
| 同区域地图卡 | ≥80% |
| 最近 POI | ≥70% |
| 经验图查询 | ≥60% |
| 冷启动 | 0%（允许） |

## 5.5 缓存失效

### 5.5.1 失效矩阵

| 事件 | Route | Card | Answer | Distance Field | Experience |
|---|---|---|---|---|---|
| BASE 版本变 | 全清 | 全清 | 全清 | 全清 | 全清 |
| VAR 变 | 受影响 | 受影响 | 全清 | 受影响 | 受影响 |
| DYN 变 | 相交 | 受影响 | 全清 | 相交 | 相交 |
| 校准变 | 全清 | 全清 | 全清 | 全清 | 全清 |
| profile 变 | 全清 | — | 全清 | 全清 | — |
| 会话切换 | 保留 | 保留 | 全清 | 保留 | 保留 |

> JumpLink/Interaction/Lane 缓存跟随同一规则：BASE/VAR 变全清；DYN 变只影响时间窗/可见性相关的 jump/interaction；profile 变全清。

### 5.5.2 “相交”判定

- 路线缓存存 `bbox` + `tiles_hash`。
- DYN 脏区域是 `zone`/`chunk`；路线 bbox 与脏区域相交 → 失效。
- 保守做法：DYN 变化直接清空 Route Cache（简单、正确、但命中率低）。
- 推荐：chunk 版本号；路线存经过的 chunk 版本；任一版本变 → 失效。

### 5.5.3 失效不是删除

- 标记 `stale`；下次查询重算；旧值保留到 LRU 淘汰。
- 避免“刚失效就删，查询又 miss”的抖动。

## 5.6 淘汰策略

### 5.6.1 LRU

- 适合：Card/Answer（访问局部性强）。
- 实现：Map + 双向链表；O(1)。

### 5.6.2 TinyLFU / W-TinyLFU

- 适合：Route Cache（Zipf 分布，热门路线重复）。
- 优点：防止一次性路线污染缓存；命中率高于 LRU。
- 实现：频率草图（Bloom filter）+ LRU 窗口；或直接用 Caffeine 思路。
- 参考：TinyLFU 论文（DOI 10.1109/PDP.2014.34）。

### 5.6.3 容量规划

| 缓存 | 单条大小 | 容量 | 内存 |
|---|---|---|---|
| Route | 1–10KB | 10k | 10–100MB |
| Card | 0.5–2KB | 1k | 0.5–2MB |
| Answer | 0.1–0.5KB | 100 | <0.1MB |
| Distance Field | 0.25–4MB | 50 | 12–200MB（需限制） |

> Distance Field 很占内存；1024×1024 的 float32 距离场 = 4MB；50 个 = 200MB。建议：只缓存 top 10 目标，或用 `Uint16` 量化。

## 5.7 写入优化

### 5.7.1 WAL

- `journal_mode=WAL`；读写不互斥。
- `synchronous=NORMAL`；崩溃最多丢最后 1 个事务（可接受）。
- 定期 `wal_checkpoint(TRUNCATE)`（如每 1000 写/60s）。

### 5.7.2 批量写

- DYN：100ms 或 100 条；事务提交。
- LOG：1s 或 100 条；`fsync` 可配置。
- 不要每条事实一个事务。

### 5.7.3 预编译语句

- 复用 `INSERT ... ON CONFLICT` 语句；避免每次 parse。
- 用 `better-sqlite3`/`node:sqlite`（Node 22+）或 `@tursodatabase/database`。
- 注意：Node 20 没有内置 `node:sqlite`；可用 `better-sqlite3`。

### 5.7.4 写入优先级

```text
P0：冲突/错误/地图加载
P1：任务关键事实（Boss/目标/障碍）
P2：普通单位
P3：低置信/装饰
```

- 队列满时丢 P3，不丢 P0/P1。
- 写入失败不阻塞查询；重试 + 写 LOG。

## 5.8 备份、迁移、完整性

### 5.8.1 备份

- 改动前：`Copy-Item` 到 `backups/dsh-map-<timestamp>`。
- 生成 `BACKUP-MANIFEST.json`（路径/大小/SHA256/排除项）。
- 生成 `ROLLBACK.md`（停止/恢复/重建/自测命令）。
- 备份后校验哈希；不只比文件数。

### 5.8.2 迁移

- `schema_version`；迁移脚本 `migrations/001_init.sql`。
- 迁移前备份；迁移后跑 `selfcheck`。
- 不兼容时拒绝加载，不“猜字段”。

### 5.8.3 完整性

- BASE：`hash` 校验；不一致拒绝加载。
- DYN：SQLite `PRAGMA integrity_check`；启动时快速检查。
- LOG：压缩后校验条数/哈希；损坏则从备份恢复。
- 缓存：损坏直接删除重建（不影响正确性）。

## 5.9 容量规划（估算）

| 数据 | 1024×1024 地图 | 备注 |
|---|---|---|
| walkable bitboard | 128KB | 1 bit/tile |
| terrain RLE | 50–200KB | 大片同质 |
| nav nodes/edges | 100KB–2MB | 取决于路点 |
| POI 距离矩阵 | 4KB–1MB | 100 POI float32 |
| DYN（1 万事实） | 2–5MB | SQLite |
| LOG（1 小时） | 5–50MB | 压缩后 |
| Route Cache（1 万） | 10–100MB | 视路线长度 |
| 经验图（1 万边） | 1–5MB | 稀疏 |

**总预算**：单张 1024×1024 地图 + 1 万 DYN + 1 万路线缓存 ≈ 50–150MB；可接受。

## 5.10 存储测试计划（含允许误差）

| 编号 | 测试 | 方法 | 通过标准（允许误差） |
|---|---|---|---|
| S-01 | schema | 迁移/校验 | 100% 通过 |
| S-02 | CRUD | 10k 次 | p95 ≤5ms |
| S-03 | WAL 崩溃 | kill -9 | 已提交 0 丢失；未提交可丢 |
| S-04 | 批量写 | 10k 条 | 比逐条快 ≥5× |
| S-05 | 缓存命中 | 重复查询 | ≥80% |
| S-06 | 失效 | 版本变化 | 100% 失效；0 旧答案 |
| S-07 | 淘汰 | 超容量 | 不崩溃；命中率下降 ≤10% |
| S-08 | 备份/恢复 | 全量 | SHA256 一致；可启动 |
| S-09 | 迁移 | schema v1→v2 | 0 数据丢失 |
| S-10 | 完整性 | 损坏注入 | 检出 100%；不静默用坏数据 |
| S-11 | 容量 | 30 天 | ≤5GB；可清理 |
| S-12 | 并发 | 4 写 + 8 读 | 0 死锁；p95 ≤10ms |
| S-13 | 64×64 chunk | 1 tile 修改 | 只脏 1 chunk；hash 正确 |
| S-14 | 沙盒 save diff | 1000 tile | 分片正确；读档 100% 恢复 |

---

# 6. 效率与性能优化

> 目标：**游戏不掉帧、AI 不等、token 不浪费。**  
> 优化顺序：先正确，再缓存，再并行，最后才上 native/WASM。

## 6.1 AI 快捷通道（架构层）

### 6.1.1 四层通道

```text
AI 请求
  │
  ├─ L0 意图路由：自然语言 → 结构化查询（0 token 额外开销）
  ├─ L1 命名路线/答案缓存：O(1) 返回（<0.5ms）
  ├─ L2 路线/距离缓存：O(1) 返回（<0.5ms）
  └─ L3 实时计算：A*/HPA*（5–50ms）
```

### 6.1.2 快捷通道的触发条件

| 条件 | 动作 |
|---|---|
| 查询是命名路线 | 直接返回缓存 |
| 查询与上次相同且 DYN 未变 | 返回 `SAME` |
| 只有一个可达目标 | 插件直接选，不问 AI |
| 最近目标唯一且风险低 | 插件直接返回 |
| 多目标/高风险/冲突 | 交给 AI |

### 6.1.3 快捷通道的收益

- 减少工具调用次数：AI 不需要“先查全图、再查附近、再算路线”。
- 减少每次返回的 token：只返回结论。
- 减少模型推理：不需要心算路径。

## 6.2 内嵌模型自动提取（Embedded Extraction）

> **云端默认不调用。** 先用确定性 CV + 本地 OCR；低置信语义升级到**本地 VLM（下载后默认开启）**；云端只做冷启动/冲突裁决（默认关闭）。

### 6.2.1 提取流水线

```text
CaptureAdapter（screen-eyes）/ ImportAdapter / 地图文件
  │
  ├─ 1. 小地图检测（模板/边缘/矩形）
  ├─ 2. 2D 标定（仿射/单应）
  ├─ 3. tile 网格推断（投影/FFT/等距变换）
  ├─ 4. walkable 分割（颜色/连通域/碰撞层）
  ├─ 5. 地形分类（HSV + kNN/规则）
  ├─ 6. POI/图标检测（模板/颜色 blob）
  ├─ 7. OCR（RapidOCR/PaddleOCR）
  ├─ 8. 语义升级（DINOv2/本地 VLM，仅低置信）
  ├─ 9. 多帧共识（多数投票/置信度）
  ├─ 10. AI 试跳/交互测试（横版/第一人称/点击式）
  ├─ 11. 自动写入 BASE/VAR + 审计 + 版本
  └─ 12. 人工可主动纠正/回滚（不阻塞自动流程）
```

**适配器**：

- 截图来自 **screen-eyes CaptureAdapter**；没有 screen-eyes 时用 ImportAdapter。
- 试跳/交互测试由 **外部 ReflexAdapter** 执行；地图插件只生成 test plan、记录结果。
- 写入：BASE 只能在 `draft` 状态写；`completed` 后冻结；后续修正写 VAR（可随时自动写）。

### 6.2.2 置信度升级策略

| 置信度 | 处理 | 成本 |
|---|---|---|
| ≥0.90 | 自动接受 | 0 |
| 0.60–0.90 | 本地 VLM/嵌入匹配 | 低 |
| 0.35–0.60 | 自动标记 + 人工可选复核 | 中 |
| <0.35 | 丢弃/标 unknown | 0 |
| 关键 POI 低置信 | 自动写入 + 审计；人工可纠正/回滚 | 中 |

### 6.2.3 本地模型档位（本机 8GB VRAM）

| 模型 | 显存 | 速度 | 用途 |
|---|---|---|---|
| RapidOCR | CPU | 快 | 文字/数字 |
| MobileSAM | CPU/GPU | 中 | 2D 分割精修 |
| DINOv2-small | <1GB | 快 | 原型/相似度 |
| Qwen3-VL 4B Q4 | ~3GB | 45–65 tok/s | 语义升级 |
| MiniCPM-V 1.3B | ~1GB | 80–120 tok/s | 轻量语义/OCR |

> 具体档位来自本机硬件记忆；实际以 benchmark 为准。  
> **本地 VLM 下载后默认开启**；用户可在 DSH 设置页关闭/切换模型；云端默认关闭。

### 6.2.4 自动提取的边界

- 只做 2D；不做 3D 重建。
- AI 全自动写入 + 审计/撤销；人工只做主动纠正；关键错误可回滚；不承诺 100% 正确。
- 提取结果必须带 `source/conf`；低置信写 `?`。
- 不把截图/地图上传云端（默认）。

## 6.3 寻路刷新率（性能视角）

| 任务 | 频率 | 预算 | 降级 |
|---|---|---|---|
| 静态图构建 | 加载时 | ≤5s | 后台，先返回旧图 |
| HPA* 预处理 | 加载时 | ≤5s | 先用 A* |
| 常规 route | 0.2–1Hz | ≤20ms | 缓存/旧路线 |
| DYN 写 | 2–10Hz | ≤5ms/批 | 合并/丢弃 P3 |
| D* Lite | 事件 | ≤50ms | 局部重算/旧路线 |
| Flow Field | 2–5Hz | ≤10ms | 降频 |
| ORCA | 10–20Hz | ≤2ms/帧 | 降频/简化 |
| 横版 jump 查询 | 按需 | ≤5ms | 缓存/最近 link |
| 第一人称 raycast | 按需 | ≤1ms | 缓存/粗筛 |
| CBS 小队 | 事件 | ≤50ms | 降级优先级规划 |
| TTL 扫描 | 2Hz | ≤5ms | 分批 |

## 6.4 多核与并发

### 6.4.1 线程模型

```text
主线程（DSH 插件）
  ├─ 工具 I/O、Card 渲染、缓存读
  ├─ 不跑 A*/OCR/DB 大批量写
  │
  ├─ Worker A：寻路（A*/HPA*/D* Lite/CBS/ORCA/平台图/车道）
  ├─ Worker B：视觉/OCR/提取/本地 VLM
  ├─ Worker C：DB 写/日志压缩
  ├─ Worker D：预计算/距离场/经验图
  └─ Worker E：AI 试跳/交互测试（可选，低频）
```

### 6.4.2 Node.js 实现

- `worker_threads` + `SharedArrayBuffer` 存栅格。
- `Atomics` 做计数器/锁；避免 `postMessage` 传大数组。
- 每个 worker 持只读快照；写回主线程合并。
- 任务队列：优先级 + deadline；超时取消。
- `piscina`（MIT）可简化 worker 池；或自写。

### 6.4.3 C#/.NET 实现（可选）

- `Parallel.For` + `ArrayPool<T>` + `Span<T>`。
- `System.Threading.Channels` 做队列。
- `BenchmarkDotNet` 做基准。
- 适合复用 screen-eyes 的 C# helper；但地图系统可以纯 Node 起步，按需加 .NET。

### 6.4.4 并发正确性

- 快照隔离；写不阻塞读。
- 单写者；批量事务。
- 锁顺序固定；超时 5s。
- 不在持锁时做重计算。
- 取消传播：`AbortSignal`/`CancellationToken`。

## 6.5 内存与 GC

- 用 TypedArray（`Uint8Array`/`Float32Array`）存栅格，避免对象数组。
- 对象池：Route/Node/Edge 复用；减少 GC。
- 避免在热路径 `JSON.parse/stringify` 大对象。
- 路线用 RLE/方向编码，不存逐格对象。
- 缓存设上限；Distance Field 用 `Uint16` 量化。
- 每 60s 记录 `process.memoryUsage()`；泄漏 >1MB/h 告警。

## 6.6 I/O 优化

- BASE 用 mmap/一次性读入；不要每次查询读文件。
- SQLite 预编译 + 事务 + WAL。
- LOG 批量写 + zstd；不要每条 fsync。
- 缓存目录与地图目录分离；避免杀毒软件扫描热文件（可加排除）。
- 不在主线程读大文件；用 stream/worker。

## 6.7 对游戏的影响

| 资源 | 目标 | 测量 |
|---|---|---|
| CPU | 平均 ≤10%，峰值 ≤25% | 任务管理器/`perf_hooks` |
| GPU | 地图查询 0；本地 VLM/OCR 可选 GPU（按需） | 任务管理器/驱动 |
| 内存 | ≤250MB | `process.memoryUsage()` |
| 游戏 FPS | 下降 ≤3% | 帧时间对比 |
| 磁盘 I/O | ≤5MB/s | 资源监视器 |
| 网络 | 0（本地） | — |

**原则**：

- 地图系统不截图时几乎不占资源。
- 视觉提取离线跑；游戏中只做轻量查询。
- 不在游戏帧循环里做 A*；用事件/查询驱动。

## 6.8 基准与 SLO

### 6.8.1 基准地图

- 64×64 空图/迷宫。
- 256×256 房间/走廊。
- 1024×1024 开放世界/大量障碍。
- 2048×2048 极限（只测 HPA*）。
- 等距地图 128×128。
- 六边形地图 128×128。
- 横版平台图 64×64（1000 平台/5000 jump link）。
- 网格第一人称 32×32。
- 点击式 20 房间/200 hotspot。
- 沙盒 256×256（chunk 64）。
- 车道图 3 车道/20 waypoint。
- 动态障碍 100 个；CBS 8 单位；ORCA 100 单位。

### 6.8.2 SLO

| 指标 | 目标 |
|---|---|
| 工具端到端 p95 | ≤50ms（不含模型） |
| A* 256×256 p95 | ≤5ms |
| HPA* 1024×1024 p95 | ≤20ms |
| 缓存命中 p95 | ≤0.5ms |
| Card 生成 p95 | ≤10ms |
| DB 写 p95 | ≤5ms |
| 横版 jump 查询 p95 | ≤5ms |
| 第一人称 raycast p95 | ≤1ms |
| CBS 8 单位 p95 | ≤50ms |
| ORCA 100 单位 | ≤2ms/帧 |
| 沙盒 1 tile 修改 | ≤2ms |
| 内存 | ≤250MB |
| 游戏 FPS 影响 | ≤3% |
| 2h soak 错误率 | ≤0.1% |

## 6.9 性能测试计划（含允许误差）

| 编号 | 测试 | 方法 | 通过标准（允许误差） |
|---|---|---|---|
| PF-01 | A* 64/256/512 | 1000 次随机 | p95 达标；p99 ≤2×p95 |
| PF-02 | HPA* 1024/2048 | 100 次 | p95 ≤20/40ms |
| PF-03 | JPS | 1000 次 | 比 A* 快 ≥2× |
| PF-04 | D* Lite | 100 次变化 | p95 ≤50ms |
| PF-05 | 缓存 | 10k 查询 | 命中 ≥80%；p95 ≤0.5ms |
| PF-06 | 并发 | 100 查询 | 0 超时；p95 ≤2× |
| PF-07 | 内存 | 2h | ≤250MB；泄漏 ≤1MB/h |
| PF-08 | 游戏 FPS | 30min | 下降 ≤3% |
| PF-09 | CPU | 30min | 平均 ≤10%；峰值 ≤25% |
| PF-10 | 冷启动 | 10 次 | ≤5s；不阻塞工具 |
| PF-11 | 大规模 DYN | 10 万事实 | 查询 p95 ≤10ms |
| PF-12 | 退化 | 强制 miss | 不崩溃；降级正确 |
| PF-13 | 横版平台图 | 1000 节点/5000 边 | p95 ≤10ms |
| PF-14 | 第一人称射线 | 1000 次 | p95 ≤1ms |
| PF-15 | 沙盒 chunk | 256 chunk | 1 tile 修改 ≤2ms |
| PF-16 | CBS/ORCA | 8 单位/100 单位 | CBS ≤50ms；ORCA ≤2ms/帧 |

## 6.10 DSH 可视化设置页（用户已确认：全部可改）

> DSH 的插件设置页不是“一个开关”，而是 **Host 半侧 + Client 半侧**：  
> Host 提供配置/Remote/数据；Client 用 slot 注册 React 页面。  
> 本工程要提供“按钮 + 表单 + 地图预览 + 导入向导 + 模型下载 + 回滚”。

### 6.10.1 包结构

```json
{
  "name": "dsh-map",
  "dsh": {
    "client": {
      "platform": "web",
      "external": ["react", "react-dom"]
    }
  },
  "exports": {
    ".": "./src/index.js",
    "./client": "./lib/client.js"
  }
}
```

- Host 入口：`src/index.js`（工具/服务/配置）。
- Client 入口：`src/client/index.tsx`（设置页/地图预览）。
- 构建：`lib/client.js` + `lib/client.<chunk>.js`。
- 浏览器半侧只在 Web/Desktop 加载；Headless 不需要。

### 6.10.2 设置页注册方式

| Slot | 用途 | key |
|---|---|---|
| `plugins.bundle.config` | 整个 `dsh-map` 组合包的配置页 | `dsh-map` |
| `plugins.item` | 如果作为官方插件卡片 | `dsh-map` |
| `plugins.tab` | 在插件页加“地图”标签 | `dsh-map` |
| `plugins.detail.section` | 诊断/健康/冲突区块 | `dsh-map` |

示例（按 DSH 文档的 slot 写法）：

```tsx
ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
  name: 'plugins.bundle.config',
  key: 'dsh-map',
  locale: 'dshMap',
}, ({ t, form }) => <MapSettingsPage t={t} form={form} />));
```

> 具体 slot 名称/参数以本机 `dsh-client-ui-settings`、`dsh-client-ui-plugin-manager` 的 README 为准；实施时先做最小页面，再逐步加。

### 6.10.3 设置页信息架构（全部）

```text
dsh-map 设置
├─ 1. 概览
│    ├─ 插件版本 / schema 版本 / DSH 版本
│    ├─ 当前地图 / 版本 / chunk 数 / DYN 事实数
│    └─ 健康：BASE/VAR/DYN/LOG/导航/模型
├─ 2. 地图导入
│    ├─ 来源：Tiled TMX / LDtk / RPG Maker / CSV / JSON / 截图 / 解包
│    ├─ 文件选择 / 拖拽 / 预览
│    ├─ 四点标定（俯视/等距/横版/第一人称）
│    ├─ 自动提取（AI） / 人工校正
│    └─ 校验 / 发布 / 版本
├─ 3. 地图查看
│    ├─ 2D Canvas：walkable/terrain/regions/POI/路线/冲突
│    ├─ 图层开关 / 缩放 / 平移 / 坐标显示
│    └─ chunk 热图 / 脏区 / 缓存命中
├─ 4. AI/模型
│    ├─ 本地 VLM：开关 / 模型 / 设备 / 置信度
│    ├─ 下载/更新/校验/离线导入
│    └─ OCR/分割/嵌入模型
├─ 5. 导航/参数
│    ├─ A*/JPS/HPA*/D*/经验图开关
│    ├─ 代价权重（地形/危险/偏好）
│    ├─ 跳跃参数（AI 试跳记录）
│    └─ 多单位 CBS/ORCA/Flow Field
├─ 6. 缓存/存储
│    ├─ chunk 大小（默认 64）
│    ├─ 缓存容量/清理/重建
│    └─ SQLite/日志/备份
├─ 7. 冲突/版本
│    ├─ 冲突列表（AI vs 人工 vs 视觉）
│    ├─ 版本历史 / diff / 回滚
│    └─ 审计日志
├─ 8. 诊断
│    ├─ selfcheck / 性能 / 错误
│    └─ 导出诊断包
└─ 9. 记忆包（后期）
     ├─ 导出 full/share/minimal
     ├─ 导入预览/合并/自动加载
     └─ 签名/哈希/隐私过滤
```

### 6.10.4 轻量模式 vs 高级模式

| 模式 | 用户 | 功能 |
|---|---|---|
| **轻量模式** | 普通玩家 | 导入地图、四点标定、AI 自动提取、下载模型、开关 VLM、清缓存、回滚 |
| **高级模式** | 制图/调试 | 图层编辑、chunk 查看、跳跃链接编辑、冲突裁决、导航参数、SQL/日志 |
| **只读模式** | 排障 | 地图预览/性能/诊断，不改数据 |

切换方式：设置页右上角 `轻量 / 高级`；高级模式需要二次确认（避免误改）。

### 6.10.5 可视化按钮清单（必须）

| 按钮 | 行为 | 风险 |
|---|---|---|
| 导入地图 | 打开文件选择/格式识别 | 低 |
| 四点标定 | 打开标定画布 | 低 |
| AI 自动提取 | 启动本地视觉/OCR/VLM | 中（可取消） |
| 试跳校准 | 让 AI 在游戏里试跳，记录参数 | 中（只读游戏） |
| 发布 BASE | 校验后写版本 | 高（二次确认） |
| 重算导航 | 清 nav 缓存 + 后台构建 | 中 |
| 清缓存 | 清 route/card/field | 低 |
| 下载模型 | 按需下载/校验/续传 | 低 |
| 回滚版本 | 恢复旧 BASE/VAR | 高（二次确认） |
| 导出记忆包（后期） | MemoryPack 全量/分享 | 中（本期禁用） |
| 导入记忆包（后期） | 预览/合并/自动加载 | 高（本期禁用） |
| 导出诊断 | 打包日志/指标/截图（脱敏） | 低 |

### 6.10.6 Host/Client 数据流

```text
Client 设置页
  ├─ 读：ctx.settings / remote / configForms
  ├─ 写：form.mutate(...) 或 remote.map.*
  └─ 预览：remote.map.preview(...) → PNG/JSON
Host dsh-map
  ├─ 配置：Config schema（volatile 字段标出）
  ├─ Remote：import/calibrate/build/preview/rollback/selfcheck
  └─ 存储：~/.dsh/dsh-map/
```

**要求**：

- 所有写操作有进度/错误/取消。
- 破坏性操作二次确认 + 备份。
- 配置 schema 校验；无效值不提交。
- 设置页不把大地图 JSON 塞进模型上下文。

### 6.10.7 设置页测试（E2E）

| 测试 | 通过标准 |
|---|---|
| 页面加载 | <2s；无控制台错误 |
| 配置保存 | 重启后保留；schema 校验 |
| 导入向导 | 3 种格式各 1 张图成功 |
| 四点标定 | RMSE ≤1 tile；可重做 |
| 地图预览 | 10 万 tile 不卡；图层开关正确 |
| 模型下载 | 断点续传/校验/取消 |
| 回滚 | 恢复到指定版本；hash 一致 |
| 权限 | 非白名单路径被拒绝 |
| 轻量/高级 | 切换不丢状态 |
| 诊断 | 导出包可复现问题 |
| 记忆包（后期） | 本期按钮禁用/提示“后期”；不崩溃 |

### 6.10.8 当前落地状态（G7）

已落地，与上表的差距都写在这里，避免以后按表误判：

- **已实现**：`settings.section` 注册（id `dsh-map`，标题「地图」）+ 五个标签页（概览 / 地图 / 导入 / 冲突回滚 / 诊断）；地图列表、详情、只读 SVG 预览；CSV / JSON / TMX / LDtk / 截图目录导入（两段式：计划 → 确认写入）；DYN 冲突查看；冻结当前版本；现场 selfcheck（存储 / 文件 hash / HPA 导航 p95）。
- **Backend 形状**：Host 侧 `mapAdmin` Typert Remote，走显式 strict 注册（`ctx.typert.register`），不是 `@Remote` 装饰器；描述符集中在 `src/host/admin-descriptors.ts`，Host 注册与浏览器 `$mount` 共用同一份。
- **明确不做**：模型下载（整块不渲染，留给 G8 与 VLM）；画布四点标定（下一轮）；发布 BASE / 试跳校准 / 重算导航 / 清缓存 / 导出诊断 / 记忆包按钮。
- **导航条目落入情况**：`settings.section` 经 `ctx.slots.inject` 注册，`order: 20`；`settings.section.icon` 复用 `plugin/icon.svg` 并以 `createElement('svg', …)` 构造（**不能返回 DOM 节点**）；文案在 `src/client/locales.ts`（`zh`/`en`）。Remote 不可用时页面显示「地图服务未连接 + 原因 + 重新检测」，**条目本身不会消失**。
- **显示密度**：`mode: 'lite' | 'advanced'`（默认 `lite`）。`lite` 显示概览/地图，`advanced` 追加导入/冲突回滚/诊断；设置页右上角可即时切换，配置只决定初始值。**它只影响显示，不改变 Host 暴露的端点或工具行为。**
- **配置校验**：`src/config.ts` 的 `resolvePluginConfig` 校验未知字段、`root` 类型/空值、`defaultMap` 形状、`mode` 枚举，失败抛 `ConfigError` 并指出字段；不得静默降级为默认值。
- **token 记录**：`src/tool/token-accounting.ts` 装饰 `map`/`nav`，把字符数、估算 token、耗时追加到 `maps/<id>/log/tokens.jsonl`；概览页显示汇总。**只记录、不设门禁**（设计文档明确要求），估算公式与 `chars` 一并落盘以便日后用真实分词器重算。
- **回滚的真实语义**：BASE 版本不可原地修改；`save` 在内容变化、写入前把旧版本存入 `versions/<hash-hex>.json` 与同名 `chunks/`（每图保留最新 5 份），`rollback` 用快照恢复成一个新版本并记录 `meta.parent_version`。已冻结（`completed`）、目标哈希等于当前版本、或该哈希没有快照时返回 `restored:false` 并给出原因——不假装能恢复到不存在的快照。
- **验证方式**：`tests/host-remote-contract.test.ts` 镜像 registry 的接收规则；`tests/host-admin.test.ts` 覆盖读写模型；`tests/client-page.test.ts` 用带声明校验的 stub context 跑真实接线（槽位未声明不注册、Remote 失败条目仍在、三态可见）；`tests/client-render.test.ts` 用真实 `react` + `jsdom` 真实挂载组件（图标必须是 React 元素、页面内容可见、重复挂载不重复渲染）；`tests/client-bundle.test.ts` 断言 bundle 外壳、无 `node:*`、含 `slots.inject`、图标用 `createElement("svg")`、无模型下载模块；`tests/config.test.ts` 与 `tests/token-observer.test.ts` 覆盖配置校验和 token 记录。端到端在真实 `dsh --profile web` 里确认 `registered=11/11`、`claimed=11/11`、`mode=lite`。Playwright 未引入：jsdom 已能捕获本次两类渲染错误，真实浏览器留给 G8 的端到端门禁。

## 6.11 模块化/按需依赖（打包延后，边界先定）

> 用户确认：打包等插件彻底完成再说；但**现在必须划边界**，否则后期拆不动。

### 6.11.1 逻辑模块

```text
dsh-map-core           # schema/store/merge/card/tools/prompt
dsh-map-nav            # A*/JPS/HPA*/D*/experience/CBS/ORCA/flow
dsh-map-vision         # 截图/小地图/OCR/分割/VLM
dsh-map-ui             # DSH 设置页/地图预览/导入向导
dsh-map-memory         # MemoryProvider/MemoryPack（后期）
dsh-map-profile-topdown
dsh-map-profile-isometric
dsh-map-profile-sideview
dsh-map-profile-sandbox
dsh-map-profile-firstperson
dsh-map-profile-pointclick
dsh-map-profile-lane
dsh-map-adapter-<game> # 可选：TMX/LDtk/RPGM/某游戏
```

### 6.11.2 依赖分层

| 层 | 依赖 | 打包 |
|---|---|---|
| 核心 | Node、SQLite（或 WASM 回退） | 必装 |
| 导航加速 | Rust/WASM（可选） | 按需 |
| 视觉 | OpenCV/OCR/ONNX | 按需 |
| 本地 VLM | llama.cpp/ONNX + 模型 | 按需下载 |
| UI | React/DSH client 基座 | Web 自带 |
| 适配器 | 各格式/游戏 | 用户选 |

### 6.11.3 版本/兼容

- 核心与包用同一 `schema_version`；适配器声明兼容范围。
- 依赖失败可降级：WASM 失败→纯 JS；SQLite 失败→JSON/WASM；VLM 失败→OCR/人工。
- 所有下载带 SHA256/签名；离线可手动放入。

---

## 6.12 AI 自训练/反射调整回路（后期；本期只留接口）

> 用户确认：外部大模型会自己写/删/暂停**反射模块**里的脚本，通过试错学习游玩；地图系统负责空间查询、记忆、证据，不负责执行脚本。  
> **本期不实现反射脚本/训练回路**；只预留 `ReflexAdapter`、记忆字段、评估接口，等反射模块建立后再接。

### 6.12.1 回路

```text
screen-eyes 观察
  → 外部大模型提议（改反射脚本/参数/策略）
  → 反射模块执行（自动触发脚本）
  → 地图系统提供 route/near/jump/interact/why
  → 评估（成功率/延迟/回归/token 附加）
  → 写 reflex/visual/adaptation/experience 记忆
  → MemoryPack 导出/分享/跨机导入
  → 继续训练
```

### 6.12.2 地图系统提供什么

| 能力 | 接口 | 说明 |
|---|---|---|
| 空间查询 | `map/nav` | 路线/附近/跳跃/交互/视线 |
| 失败解释 | `nav({op:"why"})` | 代价分解/不可达原因 |
| 记忆读写 | `map({op:"memory_*"})` | 经验/策略/原型/测试 |
| 打包 | `map({op:"pack_*"})` | MemoryPack |
| 评估证据 | `map({op:"eval"})` | 成功率/延迟/回归 |
| 反射记忆 | `ReflexAdapter` | opaque 脚本/状态/轨迹 |

### 6.12.3 反射脚本（由反射模块定义）

- 地图插件**不规定**脚本语言；只要求：
  - 每个脚本有 `id/version/trigger/condition/action/status/author/source/created_at`。
  - 可 `list/get/create/update/delete/pause/resume/test/trace`。
  - 执行有超时/权限/沙箱/限速/急停。
  - 每次执行写 trace；地图插件可读取用于评估/打包。
- 脚本格式等反射模块建立后再定；地图插件用 opaque payload 存/传。

### 6.12.4 评估与晋级

- 每个策略/脚本版本必须跑同一套测试（固定地图/种子/初始条件）。
- 指标：任务成功率、路径成功率、平均延迟、回归数、token（附加）。
- 只有“不退化且至少一项更好”才晋级；否则回滚。
- 保留 A/B 证据；MemoryPack 的 `tests/` 存计划/结果。

### 6.12.5 后期测试（不在当前门禁）

| 测试 | 通过标准 |
|---|---|
| 脚本生命周期 | create/update/pause/resume/delete 100% |
| 执行安全 | 超时/权限/急停 100% |
| 评估可复现 | 同一测试 3 次结果一致（允许噪声） |
| 晋级/回滚 | 退化 100% 回滚 |
| 记忆打包 | reflex/visual/adaptation 完整 |
| 跨机 | 导入后脚本/策略可读；需重新授权执行 |

---

# 7. Token 经济优化（附加指标，非门禁）

> **用户已确认：精度优先，取消硬 token 门禁。**  
> 本章只做“优化机会”和“测量方法”；**不许为了省 token 牺牲地图/路线/交互正确性**。  
> 原则：**能本地算的，不给模型；能给结论的，不给几何；能给增量的，不给全量；能缓存的，不重算；但正确性永远第一。**

## 7.1 成本模型

### 7.1.1 一次请求的 token 构成

```text
总输入 = 系统提示词
       + 工具 schema
       + 历史对话
       + 本轮工具结果
       + 图片 token（如果有）
总输出 = 模型正文 + 工具调用参数
```

### 7.1.2 基线（没有地图系统）

以 dsh-screen-eyes 的实测为参照：

- 两张 800×450 图 ≈ **466 token/轮**（来自旧记忆 `mem_1793703244927`）。
- 加上区域文本/提示词/历史，单轮常见 **600–1200 token**。
- 30 分钟、每 5 秒一轮 ≈ 360 轮 → **21.6 万–43.2 万 token**。
- 如果每轮还让模型描述画面/路线，输出 token 更高。

### 7.1.3 参考值（只记录/对比，不作为发布门禁）

| 指标 | 参考值 | 说明 |
|---|---|---|
| 常规查询单轮 | ~300 token | 超过不阻塞，只记录 |
| 路线查询单轮 | ~150 token | 复杂路线可更高 |
| 地图卡 brief | ~250 token | 信息密度优先 |
| 增量更新 | ~80 token | 变化多可更长 |
| 30 分钟会话 | ~30k token | **参考**；精度需要时可超 |
| 相比基线 | 降低 50–85% | 目标，不是硬指标 |
| 缓存命中率 | ≥90% | 优化项，不是正确性指标 |

> **硬规则**：如果“省 token”会导致路线错误/漏 POI/交互失败，**放弃省 token**。

### 7.1.4 价格示例（仅用于算账）

按 2026-11 检索到的 DeepSeek V4 Flash 示例价（**以官方账单为准**）：

| 项目 | 价格（每 1M token） |
|---|---|
| 输入 cache hit | $0.0028 |
| 输入 cache miss | $0.14 |
| 输出 | $0.28 |

**公式**：

```text
有效输入单价 = hit_rate × 0.0028 + (1 - hit_rate) × 0.14
```

- hit 90% → $0.0165/M
- hit 95% → $0.0097/M
- hit 99% → $0.0042/M

> 结论：**token 数量重要，但 cache hit rate 更决定账单。**  
> 地图系统必须保持“静态前缀稳定、动态内容靠后”，否则省下的 token 会被 cache miss 吃掉。

## 7.2 15 个省钱手段（按收益排序）

| # | 手段 | 做法 | 预计节省 | 风险 |
|---|---|---|---|---|
| 1 | **地图外置** | 地图存 DB，不进上下文 | 80–95% | 需要工具 |
| 2 | **只给结论** | 地标+代价+风险，不给逐格 | 70–90% | 模型可能追问 |
| 3 | **Map Card brief** | 一行一实体，固定 section | 50–70% | 信息密度高 |
| 4 | **增量协议** | 只发变化（`+~-`） | 70–90% | 需要基线 |
| 5 | **text/meta 分离** | `text` 给模型，`meta` 给程序 | 50–90% | 需确认 DSH 渲染 |
| 6 | **命名路线** | `route_named("home_shop")` | 20–40 token/次 | 需预置 |
| 7 | **答案缓存** | 同查询+DYN 未变 → `SAME` | 95% 重复查询 | 过期风险 |
| 8 | **前缀缓存** | 静态提示词在前，动态在后 | 输入成本 50–90% | 前缀被污染 |
| 9 | **PTC 模式** | `run_code` 组合工具，中间结果不进上下文 | 30–70% 多步查询 | 需 DSH 支持 |
| 10 | **本地提取** | OCR/CV/本地 VLM，不调云端 | 100% 提取 token | 本地算力 |
| 11 | **静默模式** | 无事不写正文 | 100% 闲聊 token | 用户不安 |
| 12 | **压缩/修剪** | DSH compaction/pruner/spill | 30–80% 长会话 | 丢失细节 |
| 13 | **置信度门控** | 只在“值得问”时问模型 | 20–50% 澄清 | 可能漏问 |
| 14 | **语义去重/分组** | 相同单位合并，组优先 | 30–60% 实体列表 | 丢个体差异 |
| 15 | **无图循环** | 地图查询不发截图 | 466 token/轮 | 冷启动需图 |

### 7.2.1 单轮“新增 token”账本（示例）

> 历史对话是累计的，拿“单轮新增”比较才公平；历史部分靠前缀缓存降价。

| 项目 | 基线（截图+自然语言） | 地图系统 | 说明 |
|---|---:|---:|---|
| 截图/图片 | 466 | 0 | 地图查询不发图 |
| 区域/地图文本 | 200 | 120 | Map Card brief |
| 路线文本 | 0 | 40 | 地标级 |
| 模型输出 | 150 | 40 | 只给结论 |
| **单轮新增合计** | **816** | **200** | **约 -75%** |
| 历史前缀 | 1200 | 1200 | 靠 cache hit 降价 |
| 有效输入成本 | 高（含图） | 低（hit 90%+） | 见 §7.1.4 |

> 这是“设计目标”，不是实测；必须用 §7.11 的 A/B 替换。

## 7.3 Map Card 设计（最关键的输出）

### 7.3.1 固定 section 顺序（沿用旧设计）

```text
[MAP ...] 头部
SPAWN    出生点
SLOT     塔位/建造位
RESOURCE 资源
ROUTE    预计算路线
CHOKE    咽喉
POI      兴趣点
EVENT    任务/事件
RULE     规则
NOTE     备注
```

### 7.3.2 brief 版（≤120 token）

```text
[MAP rpg_m07 ver=3 | 64x48 grid | conf .92]
S S1 (2,24) lane A every 8s
T T01 (12,20) build arrow,cannon
M M1 (40,20) ore 3
K K1 (30,24) w2
P P1 (12,8) shop open day
G G1 (60,24) core hp100
Q Q12 talk N3 @P1
R R.home_shop 24s risk .1 via K1,K2
N bridge closed until Q10
```

**Token 估算**：约 95–115 token（英文/数字为主）。

### 7.3.3 full 版（≤300 token）

在 brief 基础上加：

- 所有 POI（最多 20 个）。
- 敌人/资源状态（只给 top-k）。
- 区域列表（只给名字/tag）。
- 规则/注意事项。

**规则**：

- 超过 20 个实体 → 只给 top-k + “更多用 `near` 查询”。
- 不写几何/多边形/逐格坐标。
- 不写重复的“背景介绍”。

### 7.3.4 region 版（≤100 token）

```text
[R2 商店街 | rpg_m07 ver=3]
P1 shop (12,8) open day
P2 inn (14,8) open night
N3 shopkeeper zone R2 schedule day
E12 enemy last (18,9) conf .6
EXIT X1 -> R1 (30,4)
```

### 7.3.5 delta 版（≤60 token）

```text
D rpg_m07 t=812
+E12 enemy (68,41) conf .8
~M1 ore 3->2
-P9 shop closed
!E13 conflict
```

### 7.3.6 地图卡的“禁止项”

- 不写全图/全实体。
- 不写屏幕像素坐标。
- 不写几何/多边形。
- 不写“可能/大概/似乎”的长解释。
- 不写重复上一轮的内容。
- 不写游戏名/剧情长文。

## 7.4 增量协议（Delta Protocol）

### 7.4.1 语法

```text
D <map_id> t=<time>
+ <id> <kind> (<x>,<y>) [key=value ...]     # 新增
~ <id> <field> <old>-><new>                 # 修改
- <id> <reason>                             # 删除/消失
! <id> <conflict>                           # 冲突
= <id> <state>                              # 状态不变（可选，少用）
```

### 7.4.2 规则

- 只发“自上次查询以来”的变化。
- 变化按重要性排序：任务目标 > 危险 > 资源 > 普通单位。
- 超过 20 条 → 只发前 20 + “更多用 `delta` 分页”。
- 无变化 → `D <map_id> t=... NONE`（≤10 token）。
- 不用 JSON（JSON 的括号/引号浪费 token）；用行式。

### 7.4.3 示例

```text
D rpg_m07 t=812
+E12 enemy (68,41) conf .8
~M1 ore 3->2
-P9 shop closed
```

**Token 估算**：约 25–35 token。

## 7.5 路线输出（Route Text）

### 7.5.1 默认格式

```text
R r_8f2a: P1->K1 12s->K2 8s->P9 4s | 24s | risk .1 | conf .9
ALT K3 +6s risk .0
```

**Token 估算**：约 30–45 token。

### 7.5.2 极简格式（缓存命中/命名路线）

```text
R home_shop 24s risk .1
```

**Token 估算**：约 8–12 token。

### 7.5.3 禁止

- 不写逐格坐标。
- 不写方向序列（`EEESSS...`）。
- 不写“先向左走，再向右走”的长描述。
- 不写多个备选（最多 1 个）。
- 不写“根据地图数据……”的解释。

## 7.6 text / meta 分离（DSH 关键机制）

### 7.6.1 机制

DSH 的 `defineTool` 输出有：

- `text`：模型可见的渲染内容。
- `meta`：结构化规范值，给程序/UI/调试用。
- `render(args, value)`：决定模型看到什么。

**设计**：

```js
return {
  text: "R home_shop 24s risk .1",   // 只给模型
  meta: {
    route_id: "r_8f2a",
    landmarks: ["P1","K1","K2","P9"],
    path: { format: "rle-dir", moves: ["E",8,"SE",4,"S",6] },
    cost: 24, risk: 0.1, conf: 0.9,
    alt: { via: "K3", cost: 30, risk: 0 }
  }
};
```

**收益**：

- 完整折线/实体列表/调试信息不进入模型上下文。
- 模型只读一句话；程序仍能拿到完整数据。
- 预计节省 50–90% 的结构化输出 token。

> **验证点**：在 DSH 中确认 `render` 只渲染 `text`，`meta` 不作为模型内容。screen-eyes 的 `renderScreenEyesOutput` 只渲染 `text` + `images`，可作为参照。

## 7.7 前缀缓存（Prefix Cache）纪律

### 7.7.1 原理

- DeepSeek/Anthropic/OpenAI 的 prompt caching 都要求**从第 0 个 token 起字节级一致**。
- 任何插入/删除/重排/时间戳都会让后面的缓存失效。
- 长会话的 agent 是“append-only”，天然适合缓存。

### 7.7.2 纪律

1. **静态在前**：系统提示词、工具 schema、地图契约、固定示例。
2. **动态在后**：当前时间、玩家位置、DYN 增量、本轮查询。
3. **不在系统提示词里写时间戳/随机数/计数器**。
4. **不动态增删工具**；工具 schema 在会话内稳定。
5. **不重排工具**；顺序固定。
6. **地图卡/路线放在工具结果里**，不要注入系统提示词。
7. **插件版本/配置变化**尽量在会话开始时确定；不要中途改。
8. **多轮追加**，不要重写历史。

### 7.7.3 目标

- 稳定会话 cache hit ≥90%；长会话 ≥95%。
- 如果 DSH/提供商暴露 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`，记录并报警。
- 用 DSH `ctx.tokenMeter.measure(session)` 做测量/回归（不是门禁）。

### 7.7.4 反例

- 每轮在系统提示词开头插入“当前时间 12:34:56”。
- 每轮随机排序工具列表。
- 每轮把地图卡拼进系统提示词。
- 中途切换 agent 模式/模型/插件集。
- 动态加载/卸载工具（ToolSearch 式）导致前缀变化。

## 7.8 PTC 模式（可选但强烈推荐）

### 7.8.1 是什么

DSH `dsh-tools` 支持 `mode: ptc`：

- 只暴露 `run_code` 工具 + 生成的 SDK。
- 模型写一段程序，调用 `tools.map(...)` / `tools.nav(...)`。
- **中间结果不进入对话**；只有程序 `return`/`console.log` 的内容进入上下文。

### 7.8.2 为什么省 token

- 多步查询（status → card → near → route）可以写在一个程序里。
- 中间的地图卡/候选列表不进入模型历史。
- 只输出最终一句话。

### 7.8.3 示例

```js
const s = await tools.map({ op: "status" });
if (!s.meta.loaded) return "MAP_NOT_LOADED";
const near = await tools.map({ op: "near", at: "player", radius: 8, kinds: ["shop"] });
const shop = near.meta.items[0];
const r = await tools.nav({ op: "route", from: "player", to: shop.id, profile: "safe" });
return r.text;
```

**模型只看到**：`R P1->K1 12s->P1 | 24s | risk .1`。

### 7.8.4 注意

- PTC 是 per-agent 模式，不是 per-tool；插件要同时支持 native/PTC。
- 工具参数/结果必须是 lossless JSON。
- 不要让 PTC 程序输出大 JSON；只输出结论。

## 7.9 本地提取（零 token 冷启动）

- OCR/分割/分类/寻路全部本地。
- 云端只做“新游戏冷启动/冲突裁决”，默认关闭。
- 提取结果写 BASE/DYN；模型只读 Map Card。
- 预计节省：**100% 的提取 token**（原本要发截图给模型识别）。

## 7.10 Token 观察器（只记录，不降级）

> 用户已确认：精度优先，取消硬预算门禁。  
> 这一节不是“降级状态机”，而是“仪表盘”。

```text
Green  <60% 参考值：正常
Yellow 60–80%：记录 warning；行为不变
Red    80–100%：记录 warning；行为不变
Black  >100%：记录；行为不变（除非用户显式开启“软限制”）
```

**规则**：

- 默认**不**因为 token 超参考值而降级/截断/拒绝。
- 用户可在 DSH 设置页显式开启“软提醒”（只提示，不改变结果）。
- 任何降级都必须由用户显式配置；默认关闭。
- 如果 token 优化与正确性冲突，选正确性。

**测量**：

- 插件自己计数 `text` 字符/token 估算。
- 有 `ctx.tokenMeter` 时用真实测量。
- 原始观测按每次工具调用记录（`op`、字符数、估算 token、耗时、`cache`、`algorithm`），追加到 `maps/<id>/log/tokens.jsonl`；工具层看不到“轮”，turn 级聚合由读取侧/设置页完成。
- 报告用于优化，不作为发布门禁。

## 7.11 实验设计（A/B）

### 7.11.1 目标

证明“地图系统让你用更少 token 玩得一样好/更好”。

### 7.11.2 设计

| 组 | 条件 |
|---|---|
| A（基线） | 只用 screen-eyes 截图 + 自然语言 |
| B（地图） | screen-eyes + dsh-map 工具 + 微契约 |
| C（地图+PTC） | B + PTC 模式 |

### 7.11.3 任务

- 塔防：从出生点到核心，建 3 座塔，守 5 波。
- RPG：从家到铁匠铺，交任务，去矿洞。
- RTS：从基地到分矿，探路，回防。

### 7.11.4 指标

| 指标 | 说明 | 目标/记录 |
|---|---|---|
| tokens/turn | 每轮总 token | 记录 B vs A；不阻塞 |
| tokens/session | 30 分钟 | 记录 30k 参考；不设上限 |
| task success | 任务完成 | 门禁：B ≥ A - 2% |
| path success | 路线到达 | 门禁：≥99% |
| latency p95 | 工具端到端 | 门禁：≤50ms |
| cache hit | 前缀缓存 | 记录；优化项 |
| output length | 模型正文 | 参考；不截断 |

### 7.11.5 统计

- 每组 ≥30 次；95% 置信区间。
- 报告中位数/p95，不只均值。
- 记录失败案例；不剔除异常值（除非有日志证明是环境问题）。

## 7.12 ROI 估算

| 查询类型 | 基线 token（估） | 地图 token（估） | 节省 |
|---|---:|---:|---:|
| 路线 | 600 | 50 | 92% |
| 附近 | 500 | 40 | 92% |
| 地图卡 | 800 | 150 | 81% |
| 增量 | 600 | 30 | 95% |
| 全图 | 5000+ | 300 | 94% |
| 30 分钟 | 216k–432k | 20k–30k | 86–93% |

> 这些是**估算**，必须用 §7.11 的 A/B 实测替换。不要拿估算去汇报“已实现”。

## 7.13 Token 测试计划（含允许误差）

| 编号 | 测试 | 方法 | 通过标准（允许误差） |
|---|---|---|---|
| T-01 | Map Card brief | 20 张地图 | p95 ≤250 token；最大 ≤300 |
| T-02 | Route text | 100 条 | p95 ≤80 token；最大 ≤120 |
| T-03 | Delta | 100 次 | p95 ≤60 token；最大 ≤100 |
| T-04 | 单轮总 token | 100 轮 | p95 ≤300；最大 ≤500 |
| T-05 | 30 分钟会话 | 10 次 | **只记录** 30k/20k 参考值；不设上限/不阻塞 |
| T-06 | 对比基线 | 30 次 | 记录降低 50–70%；**不作为门禁** |
| T-07 | 缓存命中 | 长会话 | 记录 ≥90%；优化目标，不阻塞 |
| T-08 | 软提醒 | 强制超参考值 | 只提示；不改变结果/不截断 |
| T-09 | 合规 | 100 次 | 不输出全图/不编 ID ≥98% |
| T-10 | 成本 | 30 分钟 | 记录成本；不设硬上限 |

---

# 8. 提示词工程标准（逐模块）

> 目标：让模型**少读、少写、少问、少错**。  
> 原则：**契约短、工具优先、结论先行、ID 稳定、默认静默、正确性优先。**  
> 注意：本工程**没有硬 token 预算**；下面的长度是参考值，不是截断/拒绝条件。

## 8.1 提示词分层模型

```text
P0 系统微契约（always-on，≤200 token）
  ↓
P1 setup 契约（每会话一次，≤500 token）
  ↓
P2 工具描述（固定 schema，≤80 token/工具）
  ↓
P3 任务卡（动态，≤250 token）
  ↓
P4 输出 DSL（≤80 token）
  ↓
P5 错误/修复（≤40 token）
```

**为什么分层**：

- P0/P1/P2 是静态前缀，适合 prefix cache。
- P3/P4/P5 是动态内容，放在后面，不破坏前缀。
- 不要把所有规则塞进 P0；P0 只放“必须永远遵守”的 5–7 条。

## 8.2 P0：系统微契约（建议全文）

```text
【地图契约】
地图是外部数据库，不在上下文里。
需要空间答案时调用 map/nav 工具，不要心算坐标或路径。
只引用工具返回的 ID；未知写 ?，不要编造地图。
路线只报地标/代价/风险，不报逐格坐标。
默认静默；只有危险、任务变化、工具错误才输出正文。
```

**Token 估算**：约 90–110 token（中文）。

**要求**：

- 固定文本；不插时间戳/玩家名/地图名。
- 不写“你是地图专家”之类身份描述。
- 不写长示例；示例放 P1/P3。
- 不重复工具描述。

## 8.3 P1：setup 契约（每会话一次）

```text
# dsh-map 工作契约（全量 2D）

0. 先 map({op:"status"})。未加载→map({op:"build"}) 或 map({op:"import"})。
1. 要局势→map({op:"card", scope:"brief"}) 或 map({op:"near"})；不要请求全图。
2. 要路线→nav({op:"route", from, to, profile})；不要自己算路径。
3. 只引用工具返回的 ID；不要跨轮复用旧 ID。
4. 发现变化→map({op:"update", facts:[...]})；不要改 BASE。
5. 冲突→map({op:"verify"}) / map({op:"mark"})；不要静默覆盖。
6. 输出≤3行；默认静默；工具优先于自然语言。
7. 禁止：编造坐标、读全图、重复旧路线、写长解释。
8. BASE 已完成（completed）→不再改 BASE；修正写 VAR；结构大改才开新版本。
9. 地图不可用→返回错误码 + 下一步；不要猜。
```

**Token 估算**：约 300–400 token（中文）。

**返回时机**：

- `map({op:"setup"})` 返回；不要每轮注入。
- 只在会话开始/地图切换时调用一次。
- 让模型把契约留在历史里；不要重复发。

## 8.4 P2：工具描述标准

### 8.4.1 `map` 工具

```text
Query/update the external 2D map database.
Ops: status|card|near|where|delta|update|mark|verify|interact|profile|search|explain|memory_list|eval|build|import|export|selfcheck|pack_export|pack_import|pack_verify|pack_info (pack_* reserved for later).
Prefer card(brief)/near; never request the whole map.
Returns a short text + structured meta (meta is not model-facing).
```

**长度**：≤60 词。

**要求**：

- 说“做什么”，不说“怎么做”。
- 列出 op，但不解释每个 op 的长篇细节。
- 明确“不要全图”。
- 明确 `meta` 的用途（可选）。

### 8.4.2 `nav` 工具

```text
Compute a 2D route or spatial answer.
Ops: route|route_named|route_platform|route_lane|jump|interact|reach|nearest|zone|los|cover|replan.
Returns landmarks + cost + risk + ETA; full path/jump links stay in meta.
Never ask the model to calculate coordinates.
```

**长度**：≤50 词。

### 8.4.3 工具描述反模式

- 不要写“这是一个非常强大的地图工具……”（浪费 token）。
- 不要写 10 个示例（示例放 P1/P3）。
- 不要写“如果……则……”的长分支；用 op 枚举。
- 不要在描述里写游戏专有名词。

## 8.5 P3：任务卡（按模块）

### 8.5.1 冷启动/建图

```text
【建图】目标：<game/map>；来源：import|screenshot|manual|game_data；类型：grid2d|isometric2d|world2d|hex2d|graph2d|lane2d。
先 status；缺什么给什么。只问 1 个最关键的问题。
输出：step list ≤5 行；不要写长教程。
```

**用途**：让模型引导用户提供地图文件/截图/标定点。

**Token**：≤80。

### 8.5.2 地图卡查询

```text
【地图卡】scope=brief|full|region:<id>；focus=<player|task|id>。
只返回卡；不要解释卡怎么生成。
超过 20 个实体→top-k + "more via near"。
```

**Token**：≤50 + 卡片（≤250）。

### 8.5.3 路线查询

```text
【路线】from=<id> to=<id> profile=fast|safe|stealth|collect；约束=<max_risk|avoid|via>。
返回：地标+总时间+风险+置信度；备选≤1。
不要逐格；不要解释算法。
```

**Token**：≤60 + 路线（≤80）。

### 8.5.4 附近查询

```text
【附近】at=<id|pos> radius=<tiles> kinds=<shop|enemy|resource|slot> k=<1..20>。
返回：ID/kind/pos/dist/conf；按距离排序；≤k 行。
```

**Token**：≤50 + 结果（≤100）。

### 8.5.5 DYN 更新

```text
【更新】facts=[{id,kind,pos,conf,source,ttl}]。
只写变化；不改 BASE；冲突写 verify。
返回：written/conflicts；≤2 行。
```

**Token**：≤50 + 结果（≤40）。

### 8.5.6 VAR 切换

```text
【变体】activate|deactivate var=<id> when=<condition>。
先 preview；确认后 apply；返回：影响的 tile/POI/路线数量。
```

**Token**：≤50 + 结果（≤60）。

### 8.5.7 冲突处理

```text
【冲突】id=<id> field=<pos|state|owner> values=[{value,source,conf,as_of}]。
请选择：keep_new|keep_old|mark_unknown|verify。
不要静默覆盖；输出选择+理由≤1 行。
```

**Token**：≤60 + 结果（≤40）。

### 8.5.8 错误/修复

```text
【错误】code=<MAP_NOT_LOADED|MAP_INVALID|NO_PATH|STALE|CONFLICT|BUDGET>。
返回：1 行原因 + 1 个下一步动作；不要 stack trace。
```

**Token**：≤40。

### 8.5.9 会话总结

```text
【总结】只写：地图/版本、走过的关键路线、发现的变化、未解决冲突。
≤5 行；不写剧情/感受。
```

**Token**：≤100。

### 8.5.10 横版跳跃/平台

```text
【平台】from=<平台ID> to=<平台ID> 能力=<jump|dash|climb|glide>。
先查 jump link；不可达→返回缺什么（距离/高度/能力/落点）。
不要按直线距离猜；不要忽略单向平台/移动平台。
输出：link/时间/风险/是否单向；≤1 行。
```

**Token**：≤50 + 结果（≤40）。

### 8.5.11 第一人称/点击式交互

```text
【交互】view=grid_fp|point_click；at=<cell|room> facing=<n|e|s|w>；target=<hotspot|mouse>。
返回：可交互 hotspot/动词/范围/条件；不要猜不可见对象。
点击式：只报 hotspot 与动词；不要求逐格移动。
第一人称：从朝向/鼠标发 2D 射线；命中墙/门/事件。
```

**Token**：≤50 + 结果（≤60）。

### 8.5.12 自动学习/标注

```text
【学习】AI 自动试错/观察后写地图候选；每条带 source/conf/version。
BASE 只能写 draft；completed 后冻结；修正写 VAR（可随时自动写）。
试跳/交互由外部反射层执行；地图插件只规划/记录。
失败→记录 LOG；不要静默改 BASE。
人工纠正→写 VAR/override；不要删除 AI 原始记录。
关键错误→回滚；不要覆盖历史。
```

**Token**：≤50 + 结果（≤40）。

### 8.5.13 沙盒修改

```text
【沙盒】挖/建/破坏：记录 chunk(64×64)、tile、旧值/新值、工具、时间。
永久修改→VAR(scope=save)；瞬时流体/掉落→DYN。
不要每改 1 tile 重算全图；只脏 1 chunk。
```

**Token**：≤50 + 结果（≤40）。

### 8.5.14 DSH 设置页/导入

```text
【设置】用户点“导入地图/四点标定/AI 自动提取/下载模型/回滚”。
先展示预览/影响范围/风险；破坏性操作二次确认。
MemoryPack 导出/导入是后期功能；本期只显示“预留/未启用”，不要假装可用。
不要把大地图 JSON/截图塞进模型上下文；只返回结果摘要。
```

**Token**：≤50 + 结果（≤40）。

## 8.6 P4：输出 DSL

### 8.6.1 路线

```text
R <route_id>: <from> -> <landmark> <time>s -> ... -> <to> <time>s | <total>s | risk <r> | conf <c>
ALT <via> +<delta>s risk <r>
```

### 8.6.1b 跳跃/车道/交互

```text
J <from>-><to> <type> <duration>s need <abilities> conf <c>
L <lane> <from>-><to> <time>s risk <r>
I <hotspot> <verb> req <items|flags> result <op>
```

### 8.6.2 附近

```text
N <id> <kind> (<x>,<y>) <dist>t conf .<c>
```

### 8.6.3 状态

```text
S map=<id> v=<n> loaded=<0|1> dyn=<n> routes=<n> cache=<hit%>
```

### 8.6.4 错误

```text
E <code>: <one-line reason>. Next: <one action>.
```

### 8.6.5 规则

- 一行一个事实。
- 不使用 Markdown 表格（浪费 token）。
- 不使用 JSON（除非工具参数）。
- 数字/ID 优先；单位明确。
- 未知 `?`；冲突 `!`；过期 `~`。

## 8.7 输出长度参考值（非门禁）

| 输出 | 参考字符 | 参考 token（估） | 超参考值处理 |
|---|---:|---:|---|
| P0 微契约 | 260 字 | 120 | 记录；可精简 |
| P1 setup | 900 字 | 450 | 记录；可拆 |
| P2 工具描述 | 300 字符 | 80 | 记录；可精简 |
| Map Card brief | 600 字符 | 250 | 记录；可 top-k |
| Route | 200 字符 | 80 | 记录；复杂路线可更长 |
| Jump/Lane | 120 字符 | 50 | 记录；可更长 |
| Interact | 120 字符 | 50 | 记录；可更长 |
| Delta | 200 字符 | 60 | 记录；变化多可分页 |
| Near | 300 字符 | 100 | 记录；可 top-k |
| Error | 100 字符 | 40 | 记录；只留码+动作 |

> **重要**：以上不用于截断/拒绝；精度需要时可超。token 只做统计/优化。

> 字符/token 换算是近似；中文按 1.5–2 字/token，英文/数字按 3–4 字符/token。用 DSH token meter 校准。

## 8.8 缓存友好的排列

### 8.8.1 推荐顺序

```text
[系统身份/通用规则]        ← 固定
[工具 schema]              ← 固定
[P0 地图微契约]            ← 固定
[P1 setup 契约]            ← 每会话一次
[历史对话]                 ← 只追加
[P3 任务卡]                ← 动态
[工具结果]                 ← 动态
[P4 输出]                  ← 动态
```

### 8.8.2 禁止

- 在系统提示词开头插时间/随机数/玩家名。
- 每轮重排工具/段落。
- 每轮把地图卡拼进系统提示词。
- 中途增删工具。
- 中途切换 agent 模式/模型。

## 8.9 提示词测试

### 8.9.1 合规测试

| 检查 | 通过标准 |
|---|---|
| 不输出全图 | ≥98% |
| 不编造 ID | ≥98% |
| 不心算坐标 | ≥98% |
| 路线只给地标 | ≥95% |
| 默认静默 | ≥95% |
| 错误只给码+动作 | ≥98% |

### 8.9.2 理解测试

- 给 20 张地图卡 + 20 个问题；模型答对 ≥95%。
- 给 20 条路线；模型能复述地标/代价 ≥95%。
- 给 10 个冲突；模型选择合理 ≥90%。

### 8.9.3 Token 测试

- 每个模板的实际 token **只记录**（参考值 +10% 仅作观察）。
- A/B：P0+P1 vs 无契约；token 降低 30% 作为参考，准确率不降 >2%。

### 8.9.4 鲁棒性测试

- 地图未加载。
- 地图损坏。
- 坐标过期。
- 冲突数据。
- 目标不可达。
- token 参考值超出（软提醒，不阻塞）。
- 模型要求“给我全图”（必须拒绝并给替代）。

## 8.10 提示词反模式

| 反模式 | 问题 | 修正 |
|---|---|---|
| “你是一个地图专家……” | 浪费 token，不改变行为 | 删除身份描述 |
| 10 个长示例 | 占用上下文 | 只留 1 个最短示例 |
| “如果……那么……”长分支 | 模型抓不住重点 | 用 op 枚举 + 规则 |
| 每轮注入地图卡 | 破坏前缀缓存 | 放工具结果 |
| 让模型“先想路径再调用工具” | 浪费推理 token | 工具优先 |
| 输出完整 JSON | 括号/引号浪费 | 行式 DSL |
| 让模型读全图 | 上下文爆炸 | 只给 card/near |
| 让模型算坐标 | 容易错 | 工具算 |
| 让模型按直线距离判断能否跳 | 忽略高度/落点/能力 | 调 `nav({op:"jump"})` |
| 让模型点屏幕坐标 | 坐标漂移/误点 | 用 hotspot ID |
| 长解释“根据地图数据……” | 浪费输出 | 只给结论 |
| 不确定就猜 | 污染地图 | 写 `?`/`unknown` |

## 8.11 提示词测试计划（含允许误差）

| 编号 | 测试 | 方法 | 通过标准（允许误差） |
|---|---|---|---|
| PR-01 | P0 token | 计数 | 记录 ~120 token；不截断 |
| PR-02 | P1 token | 计数 | 记录 ~450 token；不截断 |
| PR-03 | 工具描述 | 计数 | 记录 ~80 token/工具；可精简 |
| PR-04 | 合规 | 100 次 | ≥98% |
| PR-05 | 理解 | 20 卡/20 问 | ≥95% |
| PR-06 | 路线复述 | 20 条 | ≥95% |
| PR-07 | 冲突选择 | 10 个 | ≥90% |
| PR-08 | 鲁棒性 | 7 种故障 | 100% 不崩溃；错误码正确 |
| PR-09 | A/B | 30 次 | 记录 token 降低 30%；准确率不降 >2% |
| PR-10 | 前缀稳定 | 长会话 | 记录 cache hit ≥90%（优化项） |

---

# 9. 参考论文、开源工具与网络资料

> **核验说明**：  
> - ✅ = 本次联网检索/官方页面已核验；  
> - ⚠️ = 旧记忆中的参考，本次未逐条核验，引用前请复核；  
> - 许可证以仓库/模型卡为准，表中只给常见情况。  
> **只列 2D 相关；3D navmesh/Recast/Detour 明确不作为核心依赖。**

## 9.1 2D 路径规划与导航

| 参考 | 类型 | 用途 | 链接 | 核验 |
|---|---|---|---|---|
| Hart, Nilsson, Raphael. *A Formal Basis for the Heuristic Determination of Minimum Cost Paths*. IEEE TSSC, 1968. | 论文 | A* 原始论文 | https://doi.org/10.1109/TSSC.1968.300136 | ✅ |
| Botea, Müller, Schaeffer. *Near Optimal Hierarchical Path-Finding*. JGD, 2004. | 论文 | HPA*：分簇+抽象+局部细化，约 10× 快、路径近最优 | https://www.semanticscholar.org/paper/Near-Optimal-Hierarchical-Path-Finding-Botea-M%C3%BCller/b0f0432ba69e4d730b93a75e3d19c8e9d811efac | ✅ |
| AIGameDev. *Near-Optimal Hierarchical Pathfinding* 综述. | 文章 | HPA* 工程解读 | https://aigamedev.com/open/reviews/near-optimal-hierarchical-pathfinding/ | ✅ |
| Harabor, Grastien. *Online Graph Pruning for Pathfinding on Grid Maps*. AAAI 2011. | 论文 | JPS：2D 均匀代价栅格加速 | https://harablog.wordpress.com/2011/09/07/jump-point-search/ | ✅ |
| Harabor, Grastien. *The JPS Pathfinding System*. SoCS 2012. | 论文 | JPS/JPS+ | https://research.monash.edu/en/publications/the-jps-pathfinding-system | ✅ |
| Koenig, Likhachev. *D* Lite*. AAAI 2002. | 论文 | 动态障碍增量重规划 | https://aaai.org/Papers/AAAI/2002/AAAI02-072.pdf | ✅ |
| Daniel, Nash, Koenig, Felner. *Theta*: Any-Angle Path Planning on Grids*. JAIR 2010. | 论文 | 2D any-angle（可选） | https://arxiv.org/abs/1401.3843 ; https://doi.org/10.1613/jair.2994 | ✅ |
| Sharon, Stern, Felner, Sturtevant. *Conflict-Based Search for Optimal Multi-Agent Path Finding*. AI 2015. | 论文 | 小队无碰撞路径（可选） | https://doi.org/10.1016/j.artint.2014.11.006 | ✅ |
| van den Berg et al. *Reciprocal n-Body Collision Avoidance (ORCA)*. | 论文 | 2D 局部避让 | https://gamma.cs.unc.edu/ORCA/ | ✅ |
| Emerson. *Crowd Pathfinding and Steering Using Flow Field Tiles*. Game AI Pro. | 书章 | 2D flow field | http://www.gameaipro.com/GameAIPro/GameAIPro_Chapter23_Crowd_Pathfinding_and_Steering_Using_Flow_Field_Tiles.pdf | ✅ |
| Red Blob Games. *Introduction to A** / *Flow Field Pathfinding*. | 教程 | A*/启发式/流场可视化 | https://www.redblobgames.com/pathfinding/a-star/introduction.html ; https://www.redblobgames.com/blog/2024-04-27-flow-field-pathfinding/ | ✅ |
| RogueBasin. *Dijkstra Maps Visualized*. | 文章 | Roguelike 距离场/自动探索 | https://roguebasin.com/index.php/Dijkstra_Maps_Visualized | ✅ |
| Phillips, Cohen, Likhachev. *Experience Graphs: Leveraging Experience in Planning*. | 论文 | 经验图：复用历史路径 | https://www.ri.cmu.edu/app/uploads/2018/01/Experience-Graphs_-Leveraging-Experience-in-Planning-compressed.pdf | ✅ |
| *E-Graphs: Bootstrapping Planning with Experience Graphs*. AAAI SoCS. | 论文 | 经验图冷启动 | https://ojs.aaai.org/index.php/SOCS/article/view/18225 | ✅ |
| Sturtevant. *Benchmarks for Grid-Based Pathfinding*. IEEE TCIAIG 2012. | 论文/基准 | 2D 地图/场景基准 | https://movingai.com/benchmarks/ | ✅ |
| PathFinding.js | 开源库 | A*/JPS/可视化参考（MIT） | https://github.com/qiao/PathFinding.js | ✅ |
| python-pathfinding | 开源库 | Python A*/Dijkstra/BFS（MIT） | https://github.com/brean/python-pathfinding | ✅ |
| Rust `pathfinding` | 开源库 | Rust A*/Dijkstra（MIT/Apache-2.0） | https://github.com/samueltardieu/pathfinding | ✅ |
| HPA* 参考实现 | 开源库 | 分簇/抽象图（检查 LICENSE） | https://github.com/hugoscurti/hierarchical-pathfinding | ✅ |
| RVO2 | 开源库 | 2D ORCA（Apache-2.0） | https://github.com/snape/RVO2 | ✅ |
| CBS 参考实现 | 开源库 | 多智能体（检查 LICENSE） | https://github.com/atb033/multi_agent_path_planning | ✅ |
| Recast/Detour | 开源库 | **3D navmesh，明确不用** | https://github.com/recastnavigation/recastnavigation | ✅ |

## 9.2 2D 地图表示、语义地图与游戏数据

| 参考 | 类型 | 用途 | 链接 | 核验 |
|---|---|---|---|---|
| Zhang et al. *MapNav: A Novel Memory Representation via Annotated Semantic Maps for VLM-based Vision-and-Language Navigation*. ACL 2025. | 论文 | 用 2D 语义地图替代历史帧，降低存储/计算 | https://aclanthology.org/2025.acl-long.638/ ; https://arxiv.org/abs/2502.13451 | ✅ |
| Tiled | 工具/格式 | 2D 瓦片地图 TMX；编辑器 GPL-2.0，只读格式 | https://github.com/mapeditor/tiled | ✅ |
| LDtk | 工具/格式 | 2D 关卡 JSON；许可证以仓库为准 | https://github.com/deepnight/ldtk | ✅ |
| RPG Maker MV/MZ 地图 JSON | 格式 | 2D 瓦片/事件导入 | 用户自己的游戏文件 | ✅ |
| OpenRA | 开源游戏 | 2D RTS 地图/寻路参考（GPL-2.0，仅参考） | https://github.com/OpenRA/OpenRA | ✅ |
| SC2LE | 论文/环境 | 2D RTS 观察/地图表示 | https://arxiv.org/abs/1708.04782 | ✅ |
| Vinyals et al. *Grandmaster level in StarCraft II*. Nature 2019. | 论文 | 2D 地图/迷雾/实体表示 | https://doi.org/10.1038/s41586-019-1724-z | ✅ |
| Godot `AStarGrid2D` | 文档 | 2D 栅格 A* 参考 | https://docs.godotengine.org/en/stable/classes/class_astargrid2d.html | ✅ |
| `earcut` | 开源库 | 2D 多边形三角化（ISC） | https://github.com/mapbox/earcut | ✅ |
| `poly2tri` | 开源库 | 2D 约束三角化（BSD-3） | https://github.com/jhasse/poly2tri | ✅ |

## 9.2b 2D 平台/第一人称/交互/坐标

| 参考 | 类型 | 用途 | 链接 | 核验 |
|---|---|---|---|---|
| A* Pathfinding for 2D Grid-Based Platformers: Adding One-Way Platforms | 教程 | 单向平台/跳跃链接 | https://code.tutsplus.com/a-pathfinding-for-2d-grid-based-platformers-adding-one-way-platforms--cms-24911t | ✅ |
| The Hobbyist Coder #3: 2D Platformers Pathfinding | 文章 | 平台寻路工程实践 | https://www.gamedeveloper.com/design/the-hobbyist-coder-3-2d-platformers-pathfinding---part-1-2 | ✅ |
| An AI and pathfinding 2D-platformer framework for Godot | 项目 | 节点链接/平台 AI | https://www.snoringcat.games/ | ✅ |
| Puzzle Dependency Graph | 设计法 | 点击式/解谜交互图 | https://www.gamedeveloper.com/design/the-puzzle-dependency-graph | ✅ |
| Red Blob Games: Hexagonal Grids | 教程 | 六边形坐标/距离/邻接 | https://www.redblobgames.com/grids/hexagons/ | ✅ |
| Isometric Tiles Math | 教程 | 等距坐标/屏幕变换 | https://clintbellanger.net/articles/isometric_math/ | ✅ |
| Tiled TMX Map Format | 文档 | 2D 瓦片导入格式 | https://doc.mapeditor.org/en/stable/reference/tmx-map-format/ | ✅ |
| LDtk Docs | 文档 | 2D 关卡 JSON | https://ldtk.io/docs/ | ✅ |

## 9.3 LLM / Agent / 记忆 / 提示词

| 参考 | 类型 | 用途 | 链接 | 核验 |
|---|---|---|---|---|
| Wang et al. *Voyager: An Open-Ended Embodied Agent with LLMs*. 2023. | 论文 | 技能库/自动课程/迭代提示；省 token 的 agent 设计 | https://arxiv.org/abs/2305.16291 | ✅ |
| Yao et al. *ReAct: Synergizing Reasoning and Acting in Language Models*. 2022. | 论文 | 工具调用/推理-行动循环 | https://arxiv.org/abs/2210.03629 | ✅ |
| Shinn et al. *Reflexion*. 2023. | 论文 | 失败反思/重试 | https://arxiv.org/abs/2303.11366 | ✅ |
| Packer et al. *MemGPT: Towards LLMs as Operating Systems*. 2023. | 论文 | 分层记忆/上下文管理 | https://arxiv.org/abs/2310.08560 | ✅ |
| Park et al. *Generative Agents*. 2023. | 论文 | 记忆流/反思/检索 | https://arxiv.org/abs/2304.03442 | ✅ |
| Liu et al. *Lost in the Middle*. 2023. | 论文 | 长上下文位置偏差；重要信息放前/后 | https://arxiv.org/abs/2307.03172 | ✅ |
| Jiang et al. *LLMLingua*. 2023. | 论文 | 提示词压缩 | https://arxiv.org/abs/2310.05736 | ✅ |
| Gim et al. *Prompt Cache: Modular Attention Reuse*. 2023. | 论文 | 前缀/模块化 KV 复用 | https://arxiv.org/abs/2311.04934 | ✅ |
| Zheng et al. *SGLang: Efficient Execution of Structured Language Model Programs*. 2023. | 论文 | RadixAttention/结构化程序 | https://arxiv.org/abs/2312.07104 | ✅ |
| Kwon et al. *vLLM: PagedAttention*. 2023. | 论文 | KV cache 分页/吞吐 | https://arxiv.org/abs/2309.06180 | ✅ |
| DeepSeek. *Context Caching / KV Cache*. | 官方文档 | 前缀缓存/价格/命中 | https://api-docs.deepseek.com/guides/kv_cache | ✅ |
| Anthropic. *Prompt Caching*. | 官方文档 | 前缀缓存/TTL | https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching | ✅ |
| OpenAI. *Prompt Caching*. | 官方文档 | 前缀缓存 | https://platform.openai.com/docs/guides/prompt-caching | ✅ |

## 9.4 2D 视觉 / OCR / 模型

| 参考 | 类型 | 用途 | 链接 | 核验 |
|---|---|---|---|---|
| OpenCV | 开源库 | 2D 图像处理/轮廓/距离变换 | https://opencv.org/ | ✅ |
| PaddleOCR | 开源库 | OCR（Apache-2.0） | https://github.com/PaddlePaddle/PaddleOCR | ✅ |
| RapidOCR | 开源库 | 轻量 OCR（ONNX） | https://github.com/RapidAI/RapidOCR | ✅ |
| MobileSAM | 开源库 | 2D 分割精修（Apache-2.0） | https://github.com/ChaoningZhang/MobileSAM | ✅ |
| DINOv2 | 开源库 | 2D 外观嵌入/原型（Apache-2.0） | https://github.com/facebookresearch/dinov2 | ✅ |
| YOLOX | 开源库 | 2D 检测（Apache-2.0） | https://github.com/Megvii-BaseDetection/YOLOX | ✅ |
| RT-DETR | 开源库 | 2D 检测（Apache-2.0） | https://github.com/lyuwenyu/RT-DETR | ✅ |
| Qwen3-VL | 模型 | 本地 VLM 语义升级（以模型卡为准） | https://github.com/QwenLM/Qwen3-VL | ✅ |
| MiniCPM-V | 模型 | 轻量 VLM（以模型卡为准） | https://github.com/OpenBMB/MiniCPM-V | ✅ |

## 9.5 存储 / 缓存 / 并发

| 参考 | 类型 | 用途 | 链接 | 核验 |
|---|---|---|---|---|
| SQLite R*Tree | 官方文档 | 2D 空间索引 | https://www.sqlite.org/rtree.html | ✅ |
| SQLite WAL | 官方文档 | 读写并发/崩溃恢复 | https://www.sqlite.org/wal.html | ✅ |
| LMDB | 开源库 | 内存映射 B+tree（OpenLDAP Public License） | https://github.com/LMDB/lmdb | ✅ |
| FlatBuffers | 开源库 | 零拷贝序列化（Apache-2.0） | https://github.com/google/flatbuffers | ✅ |
| zstd | 开源库 | 日志/地图压缩（BSD-3） | https://github.com/facebook/zstd | ✅ |
| Einziger, Friedman. *TinyLFU: A Highly Efficient Cache Admission Policy*. 2014. | 论文 | 路线缓存淘汰 | https://doi.org/10.1109/PDP.2014.34 | ✅ |
| Caffeine | 开源库 | W-TinyLFU 参考（Apache-2.0） | https://github.com/ben-manes/caffeine | ✅ |
| Node.js `worker_threads` | 官方文档 | 多核寻路/视觉 worker | https://nodejs.org/api/worker_threads.html | ✅ |
| napi-rs | 开源库 | Node 原生扩展（Rust） | https://github.com/napi-rs/napi-rs | ✅ |
| wasm-pack | 开源库 | Rust→WASM | https://github.com/rustwasm/wasm-pack | ✅ |
| BenchmarkDotNet | 开源库 | .NET 基准 | https://github.com/dotnet/BenchmarkDotNet | ✅ |

## 9.5b 存储/坐标/DSH UI 参考

| 参考 | 类型 | 用途 | 链接/路径 | 核验 |
|---|---|---|---|---|
| SQLite as tile storage (EORSA 2018) | 论文 | SQLite vs 文件/ZIP 的瓦片存储对比 | https://doi.org/10.1109/EORSA.2018.8598571 | ✅ |
| SQLite R*Tree | 文档 | 2D 空间索引 | https://www.sqlite.org/rtree.html | ✅ |
| SQLite WAL | 文档 | 并发/恢复 | https://www.sqlite.org/wal.html | ✅ |
| FlatBuffers | 开源库 | 零拷贝二进制 | https://github.com/google/flatbuffers | ✅ |
| LMDB | 开源库 | 嵌入式 KV | https://github.com/LMDB/lmdb | ✅ |
| Kuzu | 开源库 | 嵌入式图数据库 | https://github.com/kuzudb/kuzu | ✅ |
| PouchDB | 开源库 | 文档 DB/离线同步 | https://pouchdb.com/ | ✅ |
| DSH Client Modules | 本机文档 | `dsh.client`/`./client`/slot 机制 | `...\dsh-client-modules\README.zh.md` | ✅ |
| DSH Settings | 本机文档 | `settings.section`/`plugins.*.config` | `...\dsh-client-ui-settings\README.zh.md` | ✅ |
| DSH Plugin Manager | 本机文档 | 插件页/配置 slot/第三方插件 | `...\dsh-client-ui-plugin-manager\README.zh.md` | ✅ |
| DSH Settings General | 本机文档 | 设置外壳/引导/配置文件 | `...\dsh-client-ui-settings-general\README.zh.md` | ✅ |
| JSON Schema | 标准 | manifest/schema 校验 | https://json-schema.org/ | ✅ |
| RFC 8785 JSON Canonicalization | 标准 | 稳定哈希 | https://www.rfc-editor.org/rfc/rfc8785 | ✅ |
| Ed25519 (RFC 8032) | 标准 | 包签名 | https://www.rfc-editor.org/rfc/rfc8032 | ✅ |
| ZIP | 标准 | 跨 Windows 打包 | https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT | ✅ |

## 9.6 DSH 本机包文档（实现对接必读）

| 文档 | 用途 | 本机路径 |
|---|---|---|
| `dsh-tools` | `defineTool`/`ctx.tools.register`/PTC 模式/输出 schema | `C:\Users\15689\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-tools\README.zh.md` |
| `dsh-system-prompt` | `ctx.systemPrompt.section`/顺序/变量 | `...\dsh-system-prompt\README.zh.md` |
| `dsh-token-meter` | `ctx.tokenMeter.measure`/预算 | `...\dsh-token-meter\README.zh.md` |
| `dsh-compaction` | 长会话压缩 | `...\dsh-compaction\README.zh.md` |
| `dsh-compaction-tool-result-pruner` | 工具结果修剪 | `...\dsh-compaction-tool-result-pruner\README.zh.md` |
| `dsh-spill` | 大结果 spill | `...\dsh-spill\README.zh.md` |
| `dsh-agent-instructions` | AGENTS.md/预算 | `...\dsh-agent-instructions\README.zh.md` |
| `dsh-attachment` | 图片/文件附件 | `...\dsh-attachment\README.zh.md` |
| `dsh-tool-present` | 交付文件 | `...\dsh-tool-present\README.zh.md` |

> 这些文档是本机安装的 DSH 包自带的；版本可能随 DSH 升级变化，实施时以当前安装为准。

## 9.7 旧记忆中的参考（⚠️ 未核验）

以下来自 2026-11-01 的 opencode-mem 记忆原文。**本次没有逐条核验 arXiv 编号**；引用前请用官方检索复核。

| 旧记忆中的参考 | 用途 | 状态 |
|---|---|---|
| GEST 事件图（arXiv 2604.10383） | 事件图：actor+action+object+time+place | ⚠️ 未核验 |
| Agentic Video Understanding 综述（arXiv 2609.31713） | 视频/agent 理解 | ⚠️ 未核验 |
| STMA 时空记忆（arXiv 2502.10177） | 时空记忆 + 动态知识图谱 | ⚠️ 未核验 |
| MapNav 文本地图 | 2D 语义地图 | ✅ 已核验（ACL 2025） |
| MASMap / TP-MDDN | 2.5D 语义地图/双节奏 | ⚠️ 未核验 |
| USG / 4D 场景图 | 语义场景图 | ⚠️ 未核验；且 **3D/4D 不在本次范围** |
| “感知瓶颈”综述 | 感知对地图/决策的污染 | ⚠️ 未核验 |

## 9.8 许可证风险清单

| 许可证 | 项目 | 能否用 | 说明 |
|---|---|---|---|
| **AGPL-3.0** | Ultralytics YOLO、FastSAM | **不用** | 网络分发/闭源风险 |
| **GPL-2.0/3.0** | OBS、Tiled 编辑器、OpenRA | **不链接** | 只读格式/参考设计，不复制代码 |
| **Apache-2.0** | OpenCV、PaddleOCR、DINOv2、MobileSAM、RVO2、FlatBuffers | 可用 | 保留 NOTICE |
| **MIT** | PathFinding.js、python-pathfinding、node 库 | 可用 | 保留版权 |
| **BSD-3** | zstd、poly2tri | 可用 | 保留版权 |
| **Zlib** | Recast/Detour | 可用但**不用**（3D） | 与 2D 范围无关 |
| **模型权重** | Qwen3-VL、MiniCPM-V | 以模型卡为准 | 可能有额外限制 |
| **游戏数据** | RPG Maker/商业游戏地图 | 仅用户本机 | 不随插件分发 |

## 9.9 新人阅读顺序

1. **A***：Red Blob Games 的交互教程（先懂 `g/h/f`）。
2. **JPS**：作者博客 + 一张图理解“跳点/强制邻居”。
3. **HPA***：Botea 论文 + AIGameDev 解读（先懂“分簇/入口/抽象图”）。
4. **D* Lite**：只看“为什么能增量修复”，不背伪代码。
5. **Dijkstra Map / Flow Field**：RogueBasin + Game AI Pro 第 23 章。
6. **Experience Graph**：CMU 的 Experience Graphs（先懂“复用历史路径”）。
7. **MapNav**：ACL 2025（先懂“2D 语义地图替代历史帧”）。
8. **DSH**：`dsh-tools` → `dsh-system-prompt` → `dsh-token-meter`。
9. **Token**：DeepSeek KV cache 文档 + Prompt Cache 论文。
10. **再回来读本文件 §3–§8**，把设计和代码对上。

---

# 10. 实施路线图、测试门禁与风险

## 10.1 并行工程线（不区分 v1/v2，功能不砍）

> 用户已确认：**按子系统并行**；工程不区分 v1/v2，所有 2D 能力都要做。  
> G0–G8 只是“集成检查点”，不是“功能裁剪点”。  
> 下面五条线可以同时开工；每条线内部按依赖排序。

### 10.1.1 五条并行线

| 线 | 负责 | 主要产出 | 依赖 |
|---|---|---|---|
| **A 数据/存储** | schema、BASE/VAR/DYN/LOG、chunk、Store、迁移 | `dsh-map-core` 数据层、SQLite/JSON、备份/回滚 | 无 |
| **B 导航** | A*/JPS/HPA*/D*/Theta/Flow/Experience/CBS/ORCA/平台图/车道图 | `dsh-map-nav`、基准、路径缓存 | A 的 schema/快照 |
| **C 视觉/提取** | 截图、小地图、tile、OCR、分割、VLM、AI 自动学习/试跳 | `dsh-map-vision`、Map Forge、模型下载 | A 的 schema；B 的 jump link 格式 |
| **D DSH UI/集成** | 工具、提示词、设置页、地图预览、导入向导、依赖下载 | `dsh-map-ui`、`map/nav` 工具、`plugins.bundle.config` | A/B/C 的接口 |
| **E QA/评估** | 单测、黄金地图、A/B、基准、soak、回放 | 测试夹具、报告、门禁 | 全线的接口 |

> **后期线（不计入本期工期）**：MemoryPack 导出/导入、反射训练回路、模型权重分享。本期只做这些能力的**字段/接口/路径/哈希标准预留**；不要把它当本期交付。  
> 但所有当前设计必须满足“后期能打包”的约束（见 §1.16 / §3.5）。

### 10.1.2 集成检查点（不是版本）

| 检查点 | 触发 | 必须集成 | 门禁 |
|---|---|---|---|
| **I0 骨架** | A/D 完成 | 插件加载、`status`、空 Store | G0 |
| **I1 数据** | A 完成 | BASE/VAR/DYN/LOG、chunk、迁移 | G1/G3/G4/G5 |
| **I2 导航** | B 完成 A* | A*/HPA*/经验图/路线缓存 | G2/G6 |
| **I3 视角包** | C/B 完成 | 横版/第一人称/点击式/沙盒/车道 | G2b |
| **I4 UI** | D 完成 | 设置页/导入/预览/模型下载/回滚 | G7 |
| **I5 全量** | A–E | 全 2D、CBS/ORCA、自动学习 | G8 |
| **I6 发布** | 全部门禁 | 安装/卸载/备份/诊断/文档 | G8 |

### 10.1.3 建议工期（全量，不砍功能）

| 线 | 单人全职 | 2–3 人并行 |
|---|---:|---:|
| A 数据/存储 | 4–6 周 | 2–3 周 |
| B 导航 | 6–8 周 | 3–4 周 |
| C 视觉/提取 | 8–12 周 | 4–6 周 |
| D DSH UI/集成 | 4–6 周 | 2–3 周 |
| E QA/评估 | 贯穿 | 贯穿 |
| **集成/打磨** | 4–6 周 | 2–3 周 |
| **总计** | **20–30 周** | **10–16 周** |

> 这是“全量 2D + AI 自动学习 + 所有视角 + DSH UI”的量级；比旧版“塔防 MVP 4–6 周”大得多。  
> 不要用“先做 MVP”来砍功能；可以先用一张图跑通端到端，但最终要覆盖全量。

### 10.1.4 依赖关系

```text
A 数据/存储 ──► B 导航 ──► D UI/工具
      │             │
      └──► C 视觉/提取 ──┘
E QA 全程挂在不变量上
```

- A 不定，B/C 不能写死 schema。
- B 的 jump link/lane graph 格式要先定，C 才能自动生成。
- D 的接口先用 mock，A/B/C 完成后替换。
- E 的黄金地图/基准从第一天开始积累。

## 10.2 测试门禁（G0–G8 + G2b 视角包）

### G0 插件骨架

- [ ] DSH 重启后 `dsh-map` 出现在工具列表。
- [ ] `map({op:"status"})` 返回 `ok`。
- [ ] `nav({op:"route"})` 在未加载地图时返回 `MAP_NOT_LOADED`，不崩溃。
- [ ] 插件卸载后工具消失，无残留定时器。
- [ ] `dsh.plugin.json` 的 `inject` 正确。
- [ ] 无 3D 依赖（无 Recast/Detour/点云/深度库）。

**允许误差**：0（骨架必须全过）。

### G1 BASE

- [ ] schema 100%。
- [ ] 坐标 round-trip ≤1 tile。
- [ ] 关键 POI 可达 100%。
- [ ] 关键通道误封 0。
- [ ] A* vs Dijkstra 100% 一致。
- [ ] 100 条随机路线 0 穿墙。
- [ ] BASE `draft→completed` 冻结；completed 后写入 100% 拒绝（`BASE_FROZEN`）。
- [ ] `freeze_hash` 篡改 100% 检出；新版本 parent/hash 正确。
- [ ] 调试图非作者能读懂。

**允许误差**：关键项 0；普通项 ≤2%。

### G2 导航

- [ ] 1024×1024 HPA* p95 ≤20ms。
- [ ] HPA* 代价 ≤105% A*。
- [ ] Route Cache 命中 ≥80%。
- [ ] 命名路线 p95 ≤0.5ms。
- [ ] 100 并发 0 超时。
- [ ] 跨图 20 组 100% 正确。

**允许误差**：性能 +10%；最优性 +5%。

### G3 DYN

- [ ] 四道闸误丢 ≤2%、漏记 ≤5%。
- [ ] TTL 误差 ≤100ms。
- [ ] 冲突 100% 记录，0 静默覆盖。
- [ ] 2h 内存 ≤200MB。
- [ ] 崩溃恢复 0 丢已提交数据。
- [ ] 回放状态一致。

**允许误差**：时间 +10%；内存 +10%。

### G4 VAR

- [ ] 条件真/假 100% 正确。
- [ ] 多 VAR 优先级正确。
- [ ] 停用 0 残留。
- [ ] 缓存 100% 失效。
- [ ] 预览可读。

**允许误差**：0（变体错误会直接导致路线错）。

### G5 LOG

- [ ] append 100k 0 丢失。
- [ ] 压缩/解压 100% 一致。
- [ ] 回放状态一致。
- [ ] 隐私扫描 0 截图/0 用户原文。
- [ ] 30 天容量 ≤5GB。

**允许误差**：0（日志是评估依据）。

### G6 经验图

- [ ] 冷启动 100% 回退。
- [ ] 重复 20 次命中 ≥80%。
- [ ] 成功率 ≥99%。
- [ ] 代价 ≤110%。
- [ ] 0 穿墙。
- [ ] 版本变化 100% 失效。

**允许误差**：最优性 +10%；速度目标 +20%。

### G7 UI/提示词/参考值

- [ ] DSH 设置页可打开；导入/标定/预览/模型下载/回滚可用。
- [ ] 轻量/高级模式切换正常。
- [ ] 配置 schema 校验；重启保留。
- [ ] P0/P1 提示词可读；模型合规 ≥98%。
- [ ] Map Card/Route/Delta 的 token **只记录**，不作为门禁。
- [ ] cache hit **只记录**，不作为门禁。
- [ ] 软提醒开关只提示，不改变结果。

**允许误差**：UI/配置 0 阻塞；token 只报告。

### G2b 视角包（横版/第一人称/点击式/沙盒/车道）

- [ ] 横版 jump link 100% 合法；AI 试跳参数误差 ≤10%。
- [ ] 单向平台/梯子/移动平台 100% 正确。
- [ ] 网格第一人称射线命中 100%。
- [ ] 点击式 hotspot/条件 100% 正确。
- [ ] 沙盒 1 tile 修改只脏 1 chunk。
- [ ] 车道图 100% 到达；不穿墙。
- [ ] 同一地图俯视/第一人称查询一致。

**允许误差**：关键交互 0；参数 ≤10%。

### G8 发布

- [ ] 2h soak 0 崩溃；错误率 ≤0.1%。
- [ ] 游戏 FPS 下降 ≤3%。
- [ ] 内存 ≤250MB。
- [ ] 全视角包（俯视/等距/横版/沙盒/第一人称/点击式/车道）端到端通过。（当前：俯视/等距/六边形/侧视核心投影已完成）
- [ ] AI 自动学习/试跳/标注可运行；人工可纠正；可回滚。
- [ ] 本地 VLM 下载后默认开启；可关闭；离线导入可用。
- [ ] 安装/卸载脚本可用。
- [ ] 备份/回滚验证通过。
- [ ] 文档完整（本文件 + README + PARAMS）。
- [ ] 许可证/NOTICE 完整。
- [ ] 版本号/CHANGELOG 更新。

**允许误差**：性能 +10%；soak 0 崩溃。

## 10.3 风险登记表

| # | 风险 | 概率 | 影响 | 缓解 | 负责人 |
|---|---|---|---|---|---|
| R1 | 截图提取精度低 | 高 | 中 | 先导入/手工；低置信自动标记 + 人工主动纠正 | 视觉 |
| R2 | 坐标漂移 | 中 | 高 | 校准 + round-trip + 版本化 | 地图 |
| R3 | DYN 噪声/幽灵 | 高 | 中 | 四道闸 + TTL + 冲突 | 运行时 |
| R4 | 大图寻路超时 | 中 | 高 | HPA* + 缓存 + 后台重算 | 导航 |
| R5 | 缓存过期返回旧答案 | 中 | 高 | 版本键 + 相交失效 + TTL | 存储 |
| R6 | token 没省下来 | 中 | 中 | A/B + token 观察器 + 前缀纪律；不作为门禁 | 提示词 |
| R7 | 前缀缓存被插件破坏 | 中 | 高 | 静态在前/动态在后；不改工具集 | 提示词 |
| R8 | DSH API 变化 | 中 | 中 | 固定版本 + 适配层 + selfcheck | 集成 |
| R9 | 许可证问题 | 低 | 高 | 避免 AGPL/GPL；NOTICE | 法务/工程 |
| R10 | 过度拟合单一游戏 | 高 | 中 | 通用 schema + `ext` + 多游戏测试 | 架构 |
| R11 | 数据损坏 | 低 | 高 | WAL + 备份 + 校验 + 回滚 | 存储 |
| R12 | 范围蔓延到 3D | 中 | 高 | 本文明确 2D-only；评审卡住 | 负责人 |
| R13 | 用户不会用 | 中 | 中 | 新人路线 + FAQ + 示例 | 文档 |
| R14 | 多线程死锁 | 低 | 中 | 单写者 + 锁顺序 + 超时 | 运行时 |
| R15 | AI 自动标注污染地图 | 高 | 中 | 审计/版本/回滚 + 冲突记录 + 人工纠正 | 视觉/AI |
| R16 | 多视角适配复杂 | 高 | 中 | Profile + Adapter + 每类视角黄金测试 | 架构 |
| R17 | 全量范围过大 | 高 | 高 | 并行子系统 + 明确接口 + 不砍功能但分阶段集成 | 负责人 |

## 10.4 关键决策记录（ADR）

| ADR | 决策 | 理由 | 替代方案（否决） |
|---|---|---|---|
| ADR-01 | **只做 2D** | 目标游戏是 2D；3D 成本高、收益低 | 3D navmesh/点云（否决） |
| ADR-02 | **栅格优先，2D 多边形导航可选** | 简单、可解释、覆盖 RPG/TD/RTS | 3D navmesh（否决）；纯 navmesh（暂缓） |
| ADR-03 | **BASE/VAR/DYN/LOG 四层** | 旧设计已验证；职责清晰 | 单张可变地图（否决） |
| ADR-04 | **A* 默认，HPA* 大图，经验图加速** | 正确性 + 性能 + 复用 | 只用 A*（大图慢）；只用 RL（不可解释） |
| ADR-05 | **路线只给地标，完整路径进 meta** | 省 token；模型不需要逐格 | 给逐格坐标（否决） |
| ADR-06 | **只暴露 map/nav 两个工具** | 工具 schema 成本低；易缓存 | 10 个小工具（否决） |
| ADR-07 | **BASE JSON + 二进制；DYN SQLite** | 读多写少 vs 高频写 | 全 SQLite（BASE diff 难）；全 JSON（DYN 慢） |
| ADR-08 | **默认不调云端视觉** | 成本/隐私/延迟 | 每帧云端（否决） |
| ADR-09 | **静态提示词在前，动态在后** | 前缀缓存 | 每轮注入地图卡（否决） |
| ADR-10 | **当前不改造 screen-eyes** | 降低耦合/风险；地图先独立 | 直接改 screen-eyes（暂缓） |
| ADR-11 | **AI 全自动 + 审计/回滚** | 用户要求全自动；人工只主动纠正 | 逐条人工确认（否决） |
| ADR-12 | **混合存储 + hybrid 坐标** | 人工导入可读 + 全 2D + AI 优先 | 纯 SQLite/纯二进制/单一坐标（备选） |
| ADR-13 | **chunk 64×64** | 加载/脏区/压缩平衡 | 32/128/自适应（备选） |
| ADR-14 | **DSH 可视化设置页覆盖全部** | 用户要求全部可改 | 只做 CLI（否决） |
| ADR-15 | **CBS + ORCA 进核心** | 多单位/群体是 2D 游戏常见需求 | 只做单 agent（否决） |
| ADR-16 | **精度优先，取消硬 token 门禁** | 实验性插件；正确性第一 | 30k 硬预算（否决） |
| ADR-17 | **MemoryPack 后期实现，标准现在定** | 反射/训练模块未建；先定字段/接口/路径/哈希 | 现在就做完整打包（否决） |
| ADR-18 | **截图用 screen-eyes，输入用反射层** | 不重复造捕获/输入；地图只规划/记录 | 地图插件自己实现捕获/输入（否决） |
| ADR-19 | **BASE completed 冻结，VAR 随时写** | 防 AI 实战改坏基准图；修正走 VAR | BASE 永远可写（否决） |
| ADR-20 | **AI 友好=全部** | 统一工具/ID/canonical/别名/why/explain/自描述 | 只做 CLI/只给坐标（否决） |

## 10.5 发布清单

- [ ] 版本号（`package.json` / `dsh.plugin.json`）一致。
- [ ] `CHANGELOG.md` 更新。
- [ ] `README.md` 面向用户；本文件面向工程。
- [ ] `PARAMS.md` 列出所有配置。
- [ ] `NOTICE`/`LICENSE` 完整。
- [ ] 安装脚本 `install-dev.mjs` 可用。
- [ ] 卸载脚本可用。
- [ ] `selfcheck` 覆盖 DB/schema/nav/cache/prompt/settings。
- [ ] 备份/回滚脚本可用。
- [ ] 10 张黄金地图 + 全视角夹具回归通过。
- [ ] BASE `completed` 冻结/`freeze_hash`/新版本回滚通过。
- [ ] DSH 设置页在 Web/Desktop 通过 E2E；Headless 降级正常。
- [ ] 全视角包（俯视/等距/横版/沙盒/第一人称/点击式/车道）通过。
- [ ] AI 自动试跳/标注可运行；审计/撤销/回滚通过。
- [ ] CBS/ORCA/Flow Field 通过多单位测试。
- [ ] 模型下载/校验/离线导入通过。
- [ ] ScreenEyesAdapter/ReflexAdapter 可用/缺失降级通过。
- [ ] 所有记忆带 `schema_version/source/created_at/hash`；路径可移植。
- [ ] `pack_*` op 已预留但未启用；设置页显示“后期”。
- [ ] A/B 报告归档（token 只记录，不作门禁）。
- [ ] 2h soak 报告归档。
- [ ] 已知限制写进 README。

## 10.6 运维与监控

### 10.6.1 指标

| 指标 | 采集 | 告警 |
|---|---|---|
| 工具 p95 延迟 | `perf_hooks` | >100ms |
| A*/HPA* p95 | worker | >50ms |
| DB 写 p95 | SQLite | >20ms |
| 缓存命中 | 计数器 | <60% |
| DYN 过期率 | TTL 扫描 | >20% |
| 冲突率 | 冲突表 | >5% |
| token/轮 | token meter/估算 | 记录；不作为告警/门禁 |
| cache hit | 提供商/DSH | 记录；优化项 |
| 错误率 | LOG | >1% |
| 内存 | `process.memoryUsage` | >250MB |

### 10.6.2 日志

- 插件日志：`~/.dsh/dsh-map/logs/plugin.log`（滚动）。
- 地图日志：`maps/<id>/log/*.jsonl.zst`。
- 会话日志：`sessions/<id>/log.jsonl`。
- 不把日志注入模型上下文。

### 10.6.3 每周复盘

- 看 4 个数字：token/轮、cache hit、路径成功率、p95 延迟。
- 看 3 个失败案例：路线错、地图错、冲突未处理。
- 更新本文件/CHANGELOG。

## 10.7 后续增强（不属于当前全量交付）

> 当前工程已覆盖全量 2D；以下不是“v2”，而是“以后可以再加”的增强项。

- 3D/深度/体素/3D navmesh：**永久不在本工程范围**。
- 2D 多边形导航自动生成（自由 2D 的高级形态；当前以栅格/路点/可见图为主）。
- 更复杂的跨层任务/电梯时间表（**楼层=相互链接的地图**已支持；不设 `floor_id`）。
- 多阵营迷雾/视野/所有权。
- **MemoryPack 导出/导入/签名/跨机迁移**（本期只留标准）。
- **反射训练回路/训练成果共享**（等反射模块建立）。
- **模型权重/LoRA 分享**（单独 `models/` 包）。
- 云端协作地图库/分享。
- 强化学习/神经网络寻路（当前用经验图 + 经典算法）。
- 语音/自然语言导航（“带我去最近的商店”）。
- 自动游戏适配器市场。
- 与 screen-eyes 的自动观测对接（先留 adapter）。

## 10.8 已确认与待确认

### 10.8.1 已确认（不再追问）

| # | 决策 | 结果 |
|---|---|---|
| 1 | 目标游戏 | 所有含地图的 2D 游戏；用户选定具体游戏 |
| 2 | 导入来源 | Tiled/LDtk/RPGM/CSV/JSON/截图/解包/内置编辑器；人工优先，AI 自动第二 |
| 3 | 存储/坐标 | 混合 + hybrid；AI 优先；备选方案见对比文档 |
| 4 | 沙盒持久修改 | VAR（save-scoped），chunk 64×64 |
| 5 | 跳跃参数 | AI 规划 + 外部反射层试跳 + screen-eyes 反馈；地图插件记录/校验 |
| 6 | AI 标注 | BASE 可写（draft）；completed 后冻结；VAR 随时自动写；审计/回滚 |
| 7 | 本地 VLM | 下载后默认开启；可关闭；DSH 设置页控制 |
| 8 | DSH 设置页 | 全部可改（VLM/导入/标定/路径/缓存/预览/回滚） |
| 9 | 依赖 | 全部允许；截图复用 screen-eyes、输入用反射层；模型/可选运行时按需下载 |
| 10 | 多智能体 | CBS + ORCA 都进核心 |
| 11 | Token | 精度优先；取消硬门禁；只做附加指标 |
| 12 | 工程节奏 | 按子系统并行；不区分 v1/v2；功能不砍 |
| 13 | 第一人称 | 只做网格地牢 + 点击式；不做射线伪 3D |
| 14 | 楼层 | 楼层=相互链接的地图；不设 floor_id |
| 15 | MemoryPack | 后期实现；本期只定字段/接口/路径/哈希标准 |
| 16 | AI 友好 | 统一工具/稳定 ID/canonical/别名/why/explain/自描述 |

### 10.8.2 仍需确认（不阻塞开工）

| # | 问题 | 默认 | 影响 |
|---|---|---|---|
| 1 | 最终打包粒度 | 核心 + 视角包 + 适配器 | 等插件完成再定 |
| 2 | 具体首批游戏/测试夹具 | 用户选 3–5 个代表游戏 | 决定 C 线优先级 |
| 3 | 是否接受图数据库作为可选依赖 | 暂不引入，留接口 | 影响经验图/交互图实现 |
| 4 | 是否接受原生 C++ 依赖 | 只选成熟库，预编译 | 影响打包/签名 |
| 5 | 模型下载源 | 官方 + 可配置镜像 | 影响国内下载体验 |
| 6 | MemoryPack/训练共享 | 本期只留标准；后期实现 | 影响字段/接口/路径设计 |

> 以上待确认项不阻塞开工；按默认值搭骨架，但接口留好、不要写死。最终打包等插件完成后再定。

---

# 附录

## 附录 A：DSH 插件骨架（最小可运行）

### A.1 `dsh.plugin.json`

```json
{
  "name": "dsh-map",
  "description": "2D map database + navigation for DSH",
  "version": "0.1.0",
  "entry": {
    "name": "dsh-map",
    "inject": ["tools", "systemPrompt"]
  }
}
```

> 可选注入：`attachments`（冷启动截图）、`tokenMeter`（token 测量，非门禁）。缺失时要能降级。

### A.2 `cordis.patch.yml`

```yaml
- insert:
    - id: dsh-map
      name: dsh-map
```

### A.3 `src/index.js` 骨架

```js
import { defineTool } from '@deepseek-ai/dsh-tools';
import { mapSpec, navSpec } from './tools/spec.js';
import { routeMap, routeNav } from './tools/route.js';

export const name = 'dsh-map';
export const inject = ['tools', 'systemPrompt'];

export async function apply(ctx) {
  const disposers = [];

  const mapTool = {
    ...mapSpec(),
    async execute(args = {}) {
      return routeMap(args, ctx);
    },
  };
  const navTool = {
    ...navSpec(),
    async execute(args = {}) {
      return routeNav(args, ctx);
    },
  };

  disposers.push(ctx.tools.register(defineTool(mapTool)));
  disposers.push(ctx.tools.register(defineTool(navTool)));

  // 可选：短微契约；不要在这里放动态地图卡
  if (ctx.systemPrompt?.section) {
    ctx.systemPrompt.section({
      name: 'tool:dsh-map',
      order: 6100,
      text: '【地图契约】地图是外部数据库，不在上下文；需要空间答案时调用 map/nav；只引用返回 ID；路线只报地标/代价/风险；默认静默。',
    });
  }

  return () => {
    for (const d of disposers.reverse()) d?.();
  };
}
```

> `order: 6100` 是建议值；实施时用 `dsh --dump-config` 检查冲突，不要硬编码到与第一方段落冲突。

### A.4 `src/tools/spec.js` 骨架

```js
const OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string', required: true },
    meta: { type: 'object', additionalProperties: true },
  },
};

export function mapSpec() {
  return {
    name: 'map',
    description: 'Query/update the external 2D map. Ops: status|card|near|where|delta|update|mark|verify|interact|profile|search|explain|memory_list|eval|build|import|export|selfcheck|pack_export|pack_import|pack_verify|pack_info (pack_* reserved for later). Prefer card(brief)/near; never request the whole map.',
    parameters: {
      op: { type: 'string', description: 'status|card|near|where|delta|update|mark|verify|build|import|export|selfcheck' },
      map_id: { type: 'string' },
      scope: { type: 'string' },
      at: { type: 'string' },
      radius: { type: 'number' },
      kinds: { type: 'array' },
      facts: { type: 'array' },
      path: { type: 'string' },
    },
    output: {
      schema: OUTPUT,
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
  };
}

export function navSpec() {
  return {
    name: 'nav',
    description: 'Compute a 2D route or spatial answer. Ops: route|route_named|reach|nearest|zone|los|cover|replan. Returns landmarks+cost+risk; full path stays in meta.',
    parameters: {
      op: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      name: { type: 'string' },
      profile: { type: 'string' },
      constraints: { type: 'object' },
    },
    output: {
      schema: OUTPUT,
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
  };
}
```

### A.5 安装（本机 DSH）

```powershell
# 方式 1：复制到 profile（与 screen-eyes 相同）
node scripts/install-dev.mjs

# 方式 2：DSH 插件管理
dsh plugin --profile web add "file:D:/deepseek write helper/dsh-map"
```

安装后重启 DSH，确认工具可见。

### A.6 Client 设置页骨架（DSH Web）

`package.json`：

```json
{
  "name": "dsh-map",
  "exports": {
    ".": "./src/index.js",
    "./client": "./lib/client.js"
  },
  "dsh": {
    "client": {
      "platform": "web",
      "external": ["react", "react-dom"]
    }
  }
}
```

`src/client/index.tsx`：

```tsx
import React from 'react';

export const name = 'dsh-map-ui';
export const inject = ['slots'];

export function apply(ctx: any) {
  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: 'dsh-map',
    locale: 'dshMap',
  }, ({ t, form }: any) => <MapSettingsPage t={t} form={form} />));
}

function MapSettingsPage({ t, form }: any) {
  return (
    <div>
      <h2>{t('title')}</h2>
      {/* 1. 概览 */}
      {/* 2. 地图导入/四点标定 */}
      {/* 3. 地图预览 */}
      {/* 4. 本地 VLM 下载/开关 */}
      {/* 5. 导航/缓存参数 */}
      {/* 6. 冲突/版本/回滚 */}
      {/* 7. 记忆包（后期，本期禁用） */}
    </div>
  );
}
```

**注意**：

- slot 名称/参数以本机 `dsh-client-ui-settings` / `dsh-client-ui-plugin-manager` README 为准。
- `form.state`/`form.mutate` 负责配置；大地图数据走 Remote，不要塞进表单。
- 构建产物必须是 `lib/client.js`；DSH 只加载构建后的 browser bundle。
- 设置页不进入模型上下文；它是用户 UI。

## 附录 B：完整 BASE JSON 示例（2D）

```json
{
  "schema": "dsh-map/1",
  "id": "td_valley_01",
  "game": "tower_defense",
  "name": "峡谷口",
  "version": 1,
  "hash": "sha256:...",
  "profile": {
    "perspective": "top_down",
    "movement": "grid8",
    "gravity": false,
    "abilities": [],
    "interaction": "proximity",
    "view": "top_down",
    "canonical": "grid2d"
  },
  "chunk": { "size": [64, 64], "count": [1, 1] },
  "coord": {
    "type": "grid2d",
    "unit": "tile",
    "size": [64, 48],
    "origin": [0, 0],
    "screen": [800, 450],
    "calibration": { "type": "affine2d", "matrix": [12.5, 0, 0, 0, 9.375, 0], "rmse": 0.4 }
  },
  "layers": {
    "walkable": { "format": "bitboard", "path": "walkable.bin", "stride": 8 },
    "terrain": { "format": "rle", "path": "terrain.rle" },
    "regions": [
      { "id": "R1", "name": "入口", "polygon": [[0,0],[12,0],[12,48],[0,48]], "tags": ["spawn"] },
      { "id": "R2", "name": "峡谷", "polygon": [[12,0],[52,0],[52,48],[12,48]], "tags": ["choke"] },
      { "id": "R3", "name": "核心", "polygon": [[52,0],[64,0],[64,48],[52,48]], "tags": ["core"] }
    ],
    "graph": { "nodes": "nav_nodes.json", "edges": "nav_edges.json" }
  },
  "entities": {
    "spawns": [ { "id": "S1", "pos": [2,24], "lane": "A", "interval": 8 } ],
    "slots": [
      { "id": "T01", "pos": [12,20], "build": ["arrow","cannon"] },
      { "id": "T02", "pos": [20,20], "build": ["arrow","cannon"] }
    ],
    "resources": [],
    "objectives": [ { "id": "G1", "pos": [60,24], "kind": "core", "hp": 100 } ],
    "pois": [],
    "hazards": []
  },
  "rules": { "fog": false, "team_size": 1, "build_grid": 1, "movement": "8dir", "corner_cutting": false },
  "derived": {
    "chokes": [ { "id": "K1", "pos": [30,24], "width": 2 } ],
    "distances": { "format": "matrix", "path": "poi_dist.bin" },
    "routes": [
      { "id": "R.spawn_core", "from": "S1", "to": "G1", "landmarks": ["K1"], "time": 24, "risk": 0.1 }
    ]
  },
  "meta": { "source": "manual", "confidence": 1.0, "verified_at": "2026-11-06T12:00:00Z", "author": "test" },
  "ext": {}
}
```

### B.2 横版/平台跳跃片段

```json
{
  "profile": {
    "perspective": "side_view",
    "movement": "platformer",
    "gravity": true,
    "abilities": ["jump", "dash"],
    "interaction": "proximity",
    "view": "side_view",
    "canonical": "world2d"
  },
  "layers": {
    "walkable": null,
    "one_way": { "format": "json", "path": "one_way.json" },
    "ladders": { "format": "json", "path": "ladders.json" }
  },
  "entities": {
    "jump_links": [
      {
        "from": "PLAT_12", "to": "PLAT_18", "type": "jump",
        "dx": 3.5, "dy": 2.0, "maxJumpHeight": 2.2,
        "maxJumpDistance": 4.0, "duration": 0.55,
        "clearance": 1.0, "requires": ["jump"],
        "one_way": false, "confidence": 0.92, "source": "ai_test"
      }
    ]
  }
}
```

### B.3 网格第一人称/点击式片段

```json
{
  "profile": {
    "perspective": "first_person",
    "movement": "grid4",
    "gravity": false,
    "abilities": [],
    "interaction": "raycast",
    "view": "grid_fp",
    "canonical": "grid2d"
  },
  "entities": {
    "hotspots": [
      {
        "id": "H12", "kind": "hotspot", "pos": [12, 8],
        "shape": { "type": "rect", "x": 12, "y": 8, "w": 2, "h": 2 },
        "verbs": ["look", "use", "talk"],
        "requires": [{ "item": "key_brass" }],
        "result": { "op": "open", "target": "door_3" },
        "view": "point_click", "confidence": 0.95
      }
    ]
  }
}
```

## 附录 C：Map Card 三种示例

### C.1 塔防 brief

```text
[MAP td_valley_01 ver=1 | 64x48 grid | conf 1.0]
S S1 (2,24) lane A every 8s
T T01 (12,20) build arrow,cannon
T T02 (20,20) build arrow,cannon
G G1 (60,24) core hp100
K K1 (30,24) w2
R R.spawn_core 24s risk .1 via K1
```

### C.2 RPG region

```text
[R2 商店街 | rpg_m07 ver=3]
P P1 (12,8) shop open day
P P2 (14,8) inn open night
N N3 shopkeeper zone R2 schedule day
E E12 enemy last (18,9) conf .6
X X1 (30,4) -> R1
```

### C.3 RTS delta

```text
D rts_01 t=312
+E12 enemy (72,40) conf .7
~M1 ore 3->2
-O2 obstacle cleared
!E13 conflict
```

### C.4 横版平台卡

```text
[MAP platform_01 ver=3 | side_view | gravity on]
PLAT P12 (120,240) w=6 h=1
PLAT P18 (168,200) w=4 h=1
JUMP J12 (P12->P18) dx3.5 dy2.0 need jump t.55 conf.92
LADDER L1 (P12->P20) 18m
ONE_WAY O3 (P18) up=pass down=drop
ABILITY A1 jump=2.2 dash=4.0
INTERACT H4 (P18) verb=open
NOTE moving platform M2 period=4s
```

### C.5 点击式卡

```text
[MAP room_03 ver=2 | point_click]
ROOM R3 shop
HOTSPOT H12 door (x12,y8,w2,h2) verbs=open,look req=key_brass
HOTSPOT H13 NPC (x20,y8,w1,h2) verbs=talk
ITEM key_brass in=inventory
EXIT X1 -> R1
NOTE door locked until key_brass
```

## 附录 D：测试夹具清单

| 夹具 | 尺寸 | 用途 |
|---|---|---|
| `empty_64.json` | 64×64 | A*/JPS 基线 |
| `maze_128.json` | 128×128 | A*/JPS 对比 |
| `rooms_256.json` | 256×256 | HPA* |
| `open_1024.json` | 1024×1024 | HPA* 性能 |
| `dense_1024.json` | 1024×1024 | 障碍密集 |
| `iso_128.json` | 128×128 | 等距变换 |
| `hex_128.json` | 128×128 | 六边形坐标 |
| `platform_64.json` | 64×64 | 横版 jump links/单向/梯子 |
| `firstperson_32.json` | 32×32 | 网格第一人称/射线 |
| `pointclick_20.json` | 20 房间 | 点击式 hotspot/条件 |
| `sandbox_256.json` | 256×256 | 沙盒 chunk/VAR diff |
| `lane_01.json` | 3 车道 | MOBA/TD 车道图 |
| `dyn_100.json` | 256×256 | 动态障碍 |
| `rpg_room.png` | 800×450 | 截图提取（真实） |
| `pvz.png` | 800×450 | 截图提取（真实） |
| `fnf.png` | 800×450 | 截图提取（真实） |
| `mahodoru.png` | 800×450 | 截图提取（真实） |
| `golden_01..10` | 各种 | 手工黄金地图 |
| `pack_full.zip` | 全量 | MemoryPack 导出/导入（后期） |
| `pack_share.zip` | 分享 | 隐私过滤（后期） |
| `pack_old_schema.zip` | 旧 schema | 迁移测试（后期） |

## 附录 E：常用命令

```powershell
# 校验地图
node tools/mapforge.js validate maps/rpg_m07/base.json

# 构建导航
node tools/mapforge.js build maps/rpg_m07/base.json --out maps/rpg_m07

# 预览
node tools/mapforge.js preview maps/rpg_m07/base.json --out preview.png

# 运行单测
node --test tests/unit

# 运行基准
node tests/bench/astar.bench.js

# 检查 SQLite
sqlite3 "$env:USERPROFILE\.dsh\dsh-map\sessions\test\dyn.db" "PRAGMA integrity_check;"

# 备份
Copy-Item -Recurse "D:\deepseek write helper\dsh-map" "D:\deepseek write helper\backups\dsh-map-$(Get-Date -Format yyyyMMdd-HHmmss)"
```

## 附录 F：FAQ

### F.1 为什么不让模型直接读地图？

一张 1024×1024 地图逐格写进上下文是几十万 token，而且模型不擅长多步空间搜索。地图必须外置。

### F.2 为什么不做 3D navmesh？

目标游戏是 2D；3D 会引入深度/点云/体素/Recast 等复杂度和成本，收益低。2D 栅格/路点图足够。

### F.3 为什么用 SQLite 存 DYN？

DYN 高频写、带 TTL、需要索引；SQLite WAL 读写并发好、事务可靠、单文件易备份。BASE 用 JSON+二进制更适合 diff/版本化。

### F.4 为什么经验寻路不用强化学习？

RL 需要训练、不可解释、冷启动差；本工程要的是“本地、确定性、可解释、越走越快”。经验图是边权学习+路线缓存，足够。

### F.5 迷雾里怎么办？

看不见 ≠ 没有。用 `last_known`/`inferred`，路线把敌人当“风险”而不是“硬障碍”；Map Card 用 `?`。

### F.6 敌人移动很快，路线总失效怎么办？

不要每个敌人移动都重算；批量合并（100ms），只对“经过脏区域的路线”失效；用 D* Lite 局部重算；必要时用 flow field。

### F.7 怎么加一个新游戏？

写一个 adapter：地图导入/截图规则/坐标校准/POI 识别；核心 schema/导航/卡不变。先做 1 张图，再做 10 张。

### F.8 路线明显绕远，怎么查？

1. 看 `meta.path` 是否穿墙/绕路；2. 看 cost 权重；3. 看 HPA* cluster 入口；4. 看经验图是否有坏边；5. 用 A* 基准对比。

### F.9 怎么证明省了 token？

跑 §7.11 的 A/B：同任务、同模型、30 次；对比 tokens/turn、tokens/session、成功率；报告 p95 和置信区间。

### F.10 怎么回滚？

备份目录 + `ROLLBACK.md`；停止插件 → 恢复文件 → 重建依赖 → `selfcheck` → 重启 DSH。

### F.11 所有 2D 游戏真能共用一套？俯视/横版/第一人称怎么统一？

统一的是**数据层**（BASE/VAR/DYN/LOG + canonical 坐标 + ID + 查询接口）；不统一的是**移动/交互模型**。  
用 `profile` + `View/Interaction Adapter`：俯视用 `grid2d`，横版用 `world2d` + jump links，第一人称用 `grid2d` + facing/raycast，点击式用 `graph2d` + hotspot。地图真值只有一份。

### F.12 横版跳跃参数为什么要 AI 自己试？

因为跳跃高度/距离/土狼时间/单向平台/梯子/移动平台是**游戏物理**，不是地图几何。  
AI 在安全平台试跳，视觉模块测起跳点/最高点/落点，反射层记录参数；多次采样后写 jump link。人工只做主动纠正。

### F.13 AI 自动标注会不会把地图写坏？

会犯错，所以设计为：**自动写入 + 审计 + 版本 + 撤销 + 冲突记录**。  
人工不逐条确认（否则不是全自动），但可以随时纠正/回滚；关键错误有 LOG 可追溯。

### F.14 为什么取消硬 token 门禁？

用户明确：实验性插件，精度优先。  
token 只做统计/优化；如果省 token 会导致路线/交互错误，选正确性。软提醒只提示，不截断。

### F.15 CBS/ORCA 到底怎么选？

- **CBS**：小队（≤8）全局无碰撞，最优但慢；用于护送/狭窄通道。
- **ORCA**：局部避让，10–20Hz，实时平滑；用于人群/RTS。
- **组合**：HPA*/A* 全局路线 → CBS 小队排冲突 → ORCA 每帧避让 → Flow Field 大群共享目标。

### F.16 存储/坐标到底选了什么？

**混合存储**：BASE=JSON+bitboard/RLE，DYN=SQLite，LOG=JSONL+zstd；**hybrid 坐标**：每图一个 canonical + 多 derived。  
详细对比（6 存储 × 8 坐标）见 `dsh-map-storage-coordinate-options.md`；备选方案保留，Store 接口抽象。

### F.17 MemoryPack 为什么后期做？现在要做什么？

后期做是因为反射模块/训练回路还没建。现在要做的不是导出 UI，而是**统一标准**：所有记忆带 schema/version/source/hash；路径可移植；calibration 多套；`MemoryProvider` 接口；`pack_*` op 预留。这样后期直接接。

### F.18 “全插件记忆”包括什么？

地图记忆、校准、经验图/路线、反射脚本/轨迹、视觉原型/像素签名、AI 适配参数/实验、DYN/日志/截图、模型权重。默认全量；分享包可排除敏感/大文件。

### F.19 为什么 BASE 完成后冻结、VAR 可以随时写？

BASE 是“基准图”，一旦 `completed` 就冻结，避免 AI 在实战中把地图改坏；修正/沙盒修改走 VAR，可随时自动写/改写；结构大改才开新 BASE 版本。

### F.20 AI 友好到底体现在哪？

统一 `map/nav` 工具、稳定 ID、canonical 坐标、Map Card、别名搜索、`why/explain`、错误码+下一步、自描述包、可审计/回滚。模型不需要读全图/算坐标/背所有 ID。

## 附录 G：变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1.0-2D | 2026-11-06 | 首版；明确 2D-only；整理 mem/supermemory 既往信息；补充四模块施工、导航、存储、性能、token、提示词、参考 |
| v2.0-全量2D | 2026-11-06 | 第二轮决策：全量 2D、不砍功能、混合存储+hybrid 坐标、VAR save-scoped、chunk 64、AI 自动试跳/标注、本地 VLM 下载后默认开启、DSH 全量设置页、CBS/ORCA 核心、精度优先/取消硬 token 门禁、按子系统并行 |
| v2.1-全量2D | 2026-11-06 | 第三轮：MemoryPack 标准预留（后期实现）、screen-eyes 截图/反射层输入适配、BASE draft→completed 冻结、VAR 随时写、AI 友好硬标准、第一人称只做网格+点击式、楼层=链接地图、全插件记忆可移植标准 |

---

> **最后一句**：  
> 这份规划的目标不是“做一个很酷的地图编辑器”，而是**让 AI 在 2D 游戏里少看、少想、少说，却走得更对**。  
> 如果某个设计不能降低 token、不能提高路线成功率、不能减少延迟，就不要做。


