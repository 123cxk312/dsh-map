# dsh-map 插件测试说明书

> 面向：第一次接触本插件、没有项目上下文的 AI 测试者。
> 版本：`mapforge@0.2.5`（npm）｜插件 id `dsh-map`
> 日期：2026-12-08
> 本文只描述**实际存在的功能**与**如何验证**，不承诺未实现的能力。

---

## 0. 三分钟理解这个插件

它是一个 **2D 地图数据库 + 导航插件**，跑在 DSH（DeepSeek Harness）里。

它对外只提供 **两个模型工具**：

| 工具 | 作用 |
|---|---|
| `map` | 查地图：状态、列表、地图卡片、附近实体、搜索、按 id 定位 |
| `nav` | 算路径：A* 路线、可达性、最近目标、交互判定、流场、车道、跨图 |

外加一个**浏览器设置页**（Settings → 地图），用于可视化查看与管理地图。

它**不做**的事（避免误报）：不联网抓地图、不做图像生成、不在对话里画图。

**核心概念**（读输出时会遇到）：

```
BASE   静态地图：地形、可行走格、实体、区域、卡点、路线
VAR    条件覆盖：按 quest/save 状态激活的只读补丁
DYN    运行时事实：玩家位置、NPC 动态状态（本地 SQLite）
LOG    追加事件日志（只读回放）
WorldSnapshot = BASE + 可选 VAR + DYN
```

---

## 1. 安装（隔离环境，不要污染真实 profile）

**必须使用隔离的 DSH_HOME。** 不要碰 `~/.dsh`。

```powershell
$testHome = "$env:TEMP\mapforge-test"
Remove-Item -Recurse -Force $testHome -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $testHome | Out-Null

$env:DSH_HOME = $testHome
Remove-Item Env:DSH_MAP_ROOT -ErrorAction SilentlyContinue

dsh plugin --profile web add mapforge
dsh web --no-open
```

期望：
- `plugin add` 成功，无 `incompatible` 字样；
- `dsh web` 打印一行 `dsh web: http://127.0.0.1:<port>/?token=...`。

> **不要设置 `DSH_MAP_ROOT`。** 本次测试的核心之一就是验证「包内自带地图能否被自动发现」。
> 只有做第 6 节的特定用例时才显式设置它。

### 环境前提

| 项 | 要求 |
|---|---|
| Node | ≥ 24.0.0 |
| DSH | 0.2.2-rc.1 ~ 0.2.2-rc.5（peer 范围 `>=0.2.2-rc.1 <0.3.0`） |
| 平台 | Windows 已实测；Linux/macOS 未实测，属待验证项 |
| 网络 | 仅安装时需要；运行与查询不需要 |

---

## 2. 可用数据：只有一张图

npm 包内**只带一张**地图：

```
rpg_dungeon_2   v12  14x18   tile 64   status=completed（已冻结）
```

它是 RPG Maker VX Ace 风格的地下城，含 4 个区域、7 个卡点、1 条路线、主角 C1 与 NPC C2。

**如果 `map({op:"list"})` 返回多张图**，说明测试者机器上有别的 map root 被读到了——记录下来，这本身是个发现。

**如果返回空列表**，是严重缺陷（说明包内地图没被发现）。

---

## 3. 测试前：先建立基线

在开始探索前，先记录这三个结果，作为后续判断的基准：

```
1) map({op: "list"})
2) map({op: "status", map_id: "rpg_dungeon_2"})
3) nav({op: "route", map_id: "rpg_dungeon_2", from: "C1", to: "C2"})
```

预期：

| 调用 | 期望 |
|---|---|
| `list` | 恰好一行 `rpg_dungeon_2 v12 14x18 ...` |
| `status` | 以 `MAP rpg_dungeon_2 v12 completed 14x18` 开头 |
| `route` | 以 `R ` 开头（一个字母 R 加空格，**不是** `ROUTE `），含距离与步数，不含 `E ` |

把这三条的实际输出**原样**记下来。后面所有异常判断都相对它。

---

## 4. 功能清单与测试要点

### 4.1 `map` 工具（7 个 op）

| op | 必需参数 | 作用 | 重点验证 |
|---|---|---|---|
| `list` | — | 列出所有地图 | 只应有 1 张；每行含 id/版本/尺寸 |
| `status` | `map_id` | 单图状态摘要 | 含 `completed`、尺寸、hash 前缀 |
| `card` | `map_id` | 地图卡片（分段文本） | 见 4.1.1 |
| `near` | `at` | 半径内实体 | `at` 支持 id 或 `"x,y"` |
| `search` | `q` | 按 id/name/kind 搜索 | 见 4.1.2 |
| `where` | `at` | 解析 id/坐标所在位置 | 见 4.1.3 |
| `build` | `input_dir` | 从截图建图 | **本次不测**（需要素材，见第 8 节） |

#### 4.1.1 `card` —— 最值得细测的一个

```
map({op:"card", map_id:"rpg_dungeon_2", scope:"brief"})
map({op:"card", map_id:"rpg_dungeon_2", scope:"full"})
map({op:"card", map_id:"rpg_dungeon_2", scope:"region", region:"R1"})
map({op:"card", map_id:"rpg_dungeon_2", view:"isometric"})
```

验证点：

- `brief` 应比 `full` 短，但不是空；
- `focus` 省略时，应出现 `focus=C1`（默认回退到主角）；
- 含 `requires` 的热点应展开内容，形如 `req=quest=door_open,state=done`，**不是** `req=2`；
- 传入不存在的 `view` 应有明确错误，不是静默忽略。

#### 4.1.2 `search` —— 已知行为，注意别误报

```
map({op:"search", q:"shop"})
```

**预期返回空结果**（只有 `SEARCH rpg_dungeon_2 "shop"` 一行，无命中行）。

`rpg_dungeon_2` 这张图**没有 shop**：既没有名为 shop 的实体，也没有 `R.home_shop`
这样的路线。返回空是正确结果，**不是缺陷**。

如果这张图里真的返回了非空命中，那才需要核对——大概率是拿错了地图或根目录。

#### 4.1.3 `where` —— 本图没有可命名的路线 id

```
map({op:"where", at:"R.home_shop"})
```

**预期返回** `E UNKNOWN_ID: unknown entity id: R.home_shop`。

本图只有一条路线 `R.S1_C2`（`S1 -> C2`），并没有 `R.home_shop`。所以这里报
UNKNOWN_ID 是正确结果，**不是索引缺失**。

想验证路线能被 where 解析，用本图真实存在的 id：

```
map({op:"where", at:"S1"})
```

### 4.2 `nav` 工具（8 个 op）

| op | 必需参数 | 作用 | 重点验证 |
|---|---|---|---|
| `route` | `from`, `to` | A* 路线 | 见 4.2.1 |
| `why` | `from`, `to` | 不可达时解释原因 | 见 4.2.2 |
| `reach` | `from` | 可达区域 | 返回可达格数/区域 |
| `nearest` | `at`, `kinds` | 最近目标 | `kinds` 过滤生效 |
| `interact` | `at`, `target` | 交互判定 | 见 4.2.3 |
| `field` | `from` | 流场 | 大图性能（见第 7 节） |
| `lane` | `from_lane`, `to_lane` | 车道图路线 | 本图无车道，应明确报错 |
| `cross` | `from_map`, `to_map` | 跨图路线 | 只有一张图，应明确报错 |

#### 4.2.1 `route` —— 主力功能

```
nav({op:"route", map_id:"rpg_dungeon_2", from:"C1", to:"C2"})
nav({op:"route", map_id:"rpg_dungeon_2", from:"1,3", to:"8,15"})
nav({op:"route", map_id:"rpg_dungeon_2", from:"C1", to:"C2", theta:true})
nav({op:"route", map_id:"rpg_dungeon_2", from:"C1", to:"C2", corner_cutting:true})
```

验证点：

- 输出以 `R ` 开头（不是 `ROUTE `），含总距离、步数、地标（landmarks）；
- `from`/`to` 同时支持实体 id 与 `"x,y"`；
- 起终点相同应返回合理结果（0 距离），不是报错；
- 不可达时应返回 `why` 可解释的原因，不是崩溃；
- `theta:true` 只在**连续空间**（`world2d` 等）生效。`rpg_dungeon_2` 是 `grid2d`/grid4，
  该参数会被静默忽略，结果与默认**完全相同**——这是预期，**不是缺陷**。想验证 any-angle
  需要一张连续空间地图。

#### 4.2.2 `why` —— 可解释性

```
nav({op:"why", map_id:"rpg_dungeon_2", from:"C1", to:"C2"})
```

对比 `route`：`why` 在可走通时也应给出判断依据；走不通时必须说明**为什么**（墙、不可达区域、需求未满足）。

若两者输出完全相同，说明 `why` 没有额外价值，记录为改进建议。

#### 4.2.3 `interact` —— 四种模式

```
nav({op:"interact", map_id:"rpg_dungeon_2", at:"C1", mode:"proximity"})
nav({op:"interact", map_id:"rpg_dungeon_2", at:"C1", mode:"raycast", facing:"1,0"})
nav({op:"interact", map_id:"rpg_dungeon_2", at:"C1", mode:"graph"})
```

验证点：

- 距离超出 `range`（默认 1）应明确"太远"，不是静默成功；
- `raycast` 模式下，被墙阻挡应判定失败；
- 输出含 `INTERACT ` 前缀、目标 id、kind、verbs；
- 指名的 target 不存在时返回 `E TARGET_UNKNOWN: <mode> from (x,y)`，**不会**悄悄换成
  最近实体。0.2.4 之前这里会静默替换，看起来像成功。

> **本图 `hotspots` 为 null**：没有 H1，也没有任何热点。上面三行不要写 `target:"H1"`，
> 写了必定得到 `TARGET_UNKNOWN`——那是对的，不是缺陷。
> 本图能用 interact 的目标是实体（`S1`、`C2`）。验证热点逻辑需要自带含 hotspots 的地图。

### 4.3 设置页（浏览器）

```powershell
dsh web --no-open
```

打开打印的 token URL。

| 区域 | 验证点 |
|---|---|
| 设置导航 | 有「地图 / Map」条目，位置靠前 |
| 概览 tab | 插件版本、地图总数、store 路径摘要 |
| 地图 tab | 列出 `rpg_dungeon_2 v12 14x18`，可点击 |
| 详情 | 名称、游戏、版本、尺寸、实体数、content/freeze hash |
| **预览** | 有 caption（视图/尺寸/图元），有 SVG 图。见 4.3.1 |
| 历史 / 回滚 | 点「回滚到此版本」应先出现**确认面板**，不立即写入 |
| 冻结确认 | 点「冻结」应先出现确认面板 |
| 诊断 / selfcheck | 可运行，返回结构化报告 |
| Console | 无红色错误 |

#### 4.3.1 预览是本版本的重点回归项

0.2.2 里预览**完全不可用**，只显示一行红字：

```
client api: mapAdmin/preview expected 2 argument(s), got 1
```

0.2.3 已修复。请重点确认：

- 该红字**不存在**；
- 预览标题下有 caption 三项；
- SVG 图实际渲染（能看到房间/墙/标签）；
- Network 里 `POST /api/mapAdmin/preview` 返回 200。

**如果又出现那条红字，是最严重的回归，请立即报告。**

### 4.4 工具与设置页的一致性

同一个事实，两个入口应一致：

| 事实 | 工具 | 设置页 |
|---|---|---|
| 地图状态 | `map({op:"status"})` 显示 completed | 详情显示 completed |
| content hash | status 输出的前缀 | 详情里的完整值 |
| 实体数 | `card` 的实体段 | 详情的「实体」行 |

不一致即缺陷。

---

## 5. 必须测试的负向用例

不要只测成功路径。以下用例**失败才是正确行为**：

| 用例 | 期望 |
|---|---|
| `map({op:"status", map_id:"no_such_map"})` | 明确错误，非崩溃、非空成功 |
| `nav({op:"route", from:"C1", to:"999,999"})` | 明确"目标不可达/越界" |
| `nav({op:"route", from:"no_such_id", to:"C2"})` | 明确"未知实体" |
| `map({op:"card", view:"nonsense"})` | 明确枚举错误 |
| `map({op:"near", at:"C1", radius:-1})` | 明确参数错误 |
| `nav({op:"lane", from_lane:"L1", to_lane:"L2"})` | `E NO_LANES: lane route on rpg_dungeon_2`（本图无车道数据） |
| `nav({op:"cross", map_id:"rpg_dungeon_2", target_map:"nope", target:"C2"})` | `E BAD_REQUEST: cross requires from_map and to_map. Next: ...` |
| `map({op:"build", input_dir:"C:/no/such/dir"})` | 走 approval 时先报 `E FS_APPROVAL_UNAVAILABLE: approval requires a tool call id`；带 tool call id 才进入目录检查 |

判定标准：**报错信息要能指导下一步**，不能是 `undefined`、空字符串、或泛化的 `E ERROR`。

---

## 6. 隔离性与安全性用例

| 用例 | 期望 |
|---|---|
| 不设 `DSH_MAP_ROOT` | 从包内 `maps/` 读取，`list` 有 1 张图 |
| 设 `DSH_MAP_ROOT` 指向一个空目录 | `list` 为空或明确"store 为空"，不崩溃 |
| 设 `DSH_MAP_ROOT` 指向不存在路径 | 明确错误，不静默创建目录 |
| `map({op:"status", map_id:"../../etc"})` | 必须拒绝（路径穿越） |
| 在设置页触发导入，选择越界路径 | 应请求审批或拒绝，不静默读取 |
| 只读查询（`list`/`status`/`card`/`route`）后检查 `maps/` | **不应有任何新文件被写入** |
| 只读查询后检查 store 目录 | 正常 store 会写 `.audit/security.jsonl`（审计日志，非地图数据）；<br>包内 store（`node_modules`）的审计改写到 `$DSH_HOME/dsh-map/audit/<hash>.jsonl` |

最后一条很重要：`map` / `nav` 的查询路径应当纯只读。只有返回值带 `map_id` 的调用才写
`maps/<id>/log/tokens.jsonl`（旁路、失败不影响应答）；未知 id 不写。

---

## 7. 性能观察（不设硬门禁）

记录以下调用的**响应时间**，作为基线而非通过/失败判据：

| 调用 | 记录什么 |
|---|---|
| `map({op:"list"})` | 冷启动首次耗时 |
| `map({op:"card", scope:"full"})` | 单次耗时 |
| `nav({op:"route"})` | 单次耗时 |
| `nav({op:"field"})` | 单次耗时（流场，计算量最大） |

本图仅 14×18，正常应在**百毫秒级**。若某次超过 3 秒，记录 op、参数与耗时。

---

## 8. 本次不测的内容（避免无效报告）

| 项 | 原因 |
|---|---|
| `map({op:"build"})` 截图建图 | 需要真实游戏截图素材，包内不含 |
| 多地图 / MapSet / 跨图路线 | 包内只有一张图 |
| 车道图（`nav({op:"lane"})`） | 本图无车道数据 |
| VAR 状态变体 | 本图无 VAR 文件 |
| LOG 回放 | 本图无事件日志 |
| Linux / macOS | 未实测，属待验证项 |
| 视频建图（`vision`） | 需要 ffmpeg 与视频素材 |
| 11 张本地草稿图 | 不随包发布 |

**如果测试者手上有其他地图库**，可以另开一轮，但需先声明来源。

---

## 9. 如何写报告

每个发现按此结构：

```
[严重度] 标题
现象：一句话 + 实际输出片段（原样）
复现：确切调用或点击路径
期望：应当发生什么
证据：命令输出 / Console 文本 / 截图路径
影响：谁会遇到、多严重
```

严重度定义：

| 级别 | 含义 |
|---|---|
| **P0** | 插件装不上、加载失败、核心功能完全不可用 |
| **P1** | 功能可用但结果错误、数据不一致、崩溃 |
| **P2** | 报错信息不清、边缘用例失败、体验问题 |
| **P3** | 文档与实现不符、建议改进 |

**好消息也要写**：哪些功能一次通过、哪些输出符合预期。否则无法判断覆盖率。

### 报告模板

```
## 环境
DSH 版本 / Node 版本 / 平台 / 安装方式（npm 或 link）/ 是否设 DSH_MAP_ROOT

## 基线三条输出
（第 3 节的三条结果，原样）

## 通过项
- ...

## 发现问题
### [P1] 标题
现象 / 复现 / 期望 / 证据 / 影响

## 未测试项与原因
- ...

## 总体印象
一句话：能用于实际工作 / 需修复后可用 / 不可用
```

---

## 10. 测试者最容易踩的三个坑

1. **把「本图没有的东西」当 bug**
   `rpg_dungeon_2` 没有 shop、没有 `R.home_shop`、没有 hotspots（H1）。
   `search("shop")` 空、`where("R.home_shop")` 报 UNKNOWN_ID、`interact(target:"H1")`
   报 TARGET_UNKNOWN，都是正确结果。先看 `map({op:"card", scope:"full"})` 里真正有哪些 id。

2. **把「theta 没变化」当 bug**
   `theta:true` 只在连续空间生效。本图是 grid4，参数被静默忽略，结果与默认完全一致。

3. **把「`build` 失败」当 bug**
   它需要截图素材，包内没有；而且未带 tool call id 时先报
   `FS_APPROVAL_UNAVAILABLE`，这是审批链的正常前置，不是建图失败。

---

## 11. pnpm 用户注意

pnpm 12 默认 `minimumReleaseAge: 1440`（分钟，即 24 小时），刚发布的版本会被跳过并
回退到旧版，于是你以为测的是 0.2.4，实际装的是 0.2.2。

- 安装指定版本：`pnpm add mapforge@0.2.4`
- 或临时放开年龄门：在 `pnpm-workspace.yaml` 里设 `minimumReleaseAge: 0`
- 用 `pnpm list mapforge` 确认实际版本，再开始测试。

另外 0.2.4 修复了 pnpm 硬链接导致地图不可读的 P0：0.2.2/0.2.3 在 pnpm 下的
`map({op:"list"})` 会返回 `FS_HARD_LINK`，设置页列表为空。看到这个错误说明版本太旧。

---

## 12. 一句话验收标准

> 用一个陌生 AI 的标准衡量：**它能否只读这份说明书，独立完成安装、找到地图、算出路线、打开预览、并写出可复现的问题报告。**

如果它能做到，说明插件的基本可用性成立。
如果它卡在某一步，那个卡点就是最该优先修的地方——**比任何内部测试都更能反映真实用户体验**。
