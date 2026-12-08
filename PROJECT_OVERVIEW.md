# dsh-map 项目总览

最后更新：2026-12-08
适用范围：`D:\opencode\MAP`
维护规则：功能、接口、目录结构变化后同步本文档；用户文档见 `README.md`，硬规则见 `AGENTS.md`。本文档与 §8 变更记录是唯一的进度来源。

## 1. 项目定位

`dsh-map` 是面向 DSH 的 2D 地图数据层与插件：

- 把游戏地图转成结构化 BASE（JSON + 分块二进制）
- 提供查询、空间查询、路线导航、Map Card
- 从截图/视频生成 BASE、visual、交付物与 Dyn 人物帧
- 通过 DSH 的 `map` / `nav` 两个工具对外服务（截图建图是 `map({op:"build"})`）

建图来源：视觉截图/视频（主路线），以及 CSV / JSON / TMX / LDtk / RPG Maker `.rvdata2` 导入。

## 2. 架构

```text
BASE  静态世界：base.json + chunks/* + visual.json/bin/png + meta.json
VAR   条件覆盖：var/<var_id>.json（when + chunks/entities/portals/regions）
DYN   运行时事实：dyn/state.json（dyn/2）+ dyn/player.png
LOG   追加事件：log/events.jsonl + log/parts/*（append-only、seq、rotate、compress、replay）

WorldSnapshot = BASE + 可选 VAR + DYN（只读投影，TTL/conf 过滤）
```

边界：

- BASE/VAR/DYN/LOG 全部经 `SafeFs` 读写；`map`/`nav`/`log replay` 纯只读。
- DYN 写入使用乐观锁：`expected_rev` + actor `version`，冲突抛 `ERR_DYN_CONFLICT` 并写 `conflict` 事件。
- `dyn/1` 只读兼容；新写入一律 `dyn/2`。
- DYN 只做本地单写者（SQLite WAL + `BEGIN IMMEDIATE`），无常驻进程，TTL 通过 `dyn sweep` 落盘；禁止把数据库放网络共享或做多机共享。

## 3. 当前状态

- 地图：维护者库 **13 张**（11 draft + 3 completed），`verify --all` 13/13 OK，validation 统一到 `dsh-map/validation/2`（无日志时 B-26 skip）。**公开仓库与 npm 包都只含 `maps/rpg_dungeon_2` 一张**（19 个文件，约 700 KB），已冻结（`status=completed`），安装后即可用。
- DYN 默认后端：本地 SQLite（WAL），`maps/<id>/dyn/dyn.sqlite`；JSON 保留为导入/导出兼容格式。
- 测试：以 `npm test` 输出与 CI 为准；2026-12-08 实测 **977 条**（918 pass / 0 fail / 59 skip）。typecheck、build、`manifest verify`、`hash-acceptance` 通过；`npm run bench:nav` 的 1024² HPA p95 门禁通过。59 skip 来自采集帧不随仓库发布，属预期。
- G7 设置页已可用：Host `mapAdmin` Typert Remote（显式 strict 注册）+ 浏览器 `settings.section`；两段式导入；轻量/高级模式；配置校验；token 只记录不设门禁。模型下载与四点标定明确不在本轮。
- 本轮修掉 5 个只有真实 DSH 环境才暴露的缺陷（导航条目消失、内容空白、一直连接、按钮黑底、B-12 误报），当时单元测试全绿——**已经用真实渲染测试和变异验证补上门禁**，细节见 §8。
- hash profile：地图 `dsh-map/hash/2`，MapSet `dsh-map/mapset/1`；`set_hash=sha256:38dcac90…`，`manifest_hash=sha256:ac49fdc2…`。

## 3.1 分发

- npm 包名 **`mapforge`**，插件在 DSH 中的 id 仍是 **`dsh-map`**（设置页 section、工具名、
  `dsh-map/*` 协议标识、地图根目录都不变）。改名的原因：npm 以「Package name too similar
  to existing package is-map」拒绝 `dsh-map`。
- 安装：`dsh plugin --profile web add mapforge`。包内自带已冻结的 `rpg_dungeon_2`，
  不需要 clone 或额外下载地图。
- 源码开发仍走 `link:`，见 README 的「安装与启用」。
- 版本与 tag：`v0.2.2` 对应 `mapforge@0.2.2`；`v0.2.1` 与 `v0.2.0-hardened` 保留为历史快照。
- `mapforge@0.0.0-stage` 是 npm staged publishing 的占位符，无害，`latest` 指向 `0.2.2`。

旗舰地图 `rpg_dungeon_2` v12（已冻结，`status=completed`）：

```text
14x18, tile 64, canvas 896x1152, game=rpg_maker_vxace_dungeon
coverage canvas 1 / content 0.798 / walkable 0.617
4 regions, 7 chokes, 1 route
C2 (8,15) 静态 NPC；C1 主角在 dyn @ (1,3)
content sha256:5f4463a1…  visual sha256:ab5ed1a9…  files sha256:0b33bf0a…
freeze sha256:e2e57699…
dyn/2 rev=2  dyn_hash sha256:0aae90f6…
```

其他：`smb1_1_1` v5（191×15，S1→G1 35.4t / 21 jumps，content `sha256:6cabf67f…`）；`rpg_demo_01` v7（100×100，6 regions / 1 choke / 3 routes）。

## 4. 目录结构（精简）

```text
src/
  core/hash/        规范化 JSON、SHA-256、hash profile
  map/              store（含 walkable/solid/terrain/ladders 四层）、schema、derive、merge、world、dyn-*、var-*、log-*、token-observer
  view/             ViewProfile、四视图投影、RenderFrame、SVG、HTML viewer
  nav/              astar/dijkstra、平台图、route、JPS/HPA*/Theta*/D* Lite/flow/CBS/ORCA
  query/            MapIndex、实体解析
  card/             Map Card V2（VIEW 元数据 + 投影覆盖）
  image/            stitch、grid、calibrate、characters、build、render、errors
  vision/           capture/reflex 适配器、视觉标注契约、标注→梯子投影（ladder-projection）
  host/             设置页后端：admin（只读）、admin-actions（写）、admin-descriptors（Remote 描述符）、admin-remote（Gateway 接收者）、admin-service
  config.ts         插件配置校验 + 轻量/高级模式
  client/           浏览器半侧：设置页、wiring（槽位 + 命名空间接线）、locales、DOM helpers、DSH 环境类型
  tool/             map / nav 定义、helpers、token-accounting（只记录）
  security/         SafeFs、PathPolicy、approval、audit、limits
  cli/mapforge.ts   全部 CLI 子命令
  plugin.ts         DSH 插件入口（apply / approval / systemPrompt / 设置页挂载）
plugin/             icon.svg、locale
config/             安全与插件配置说明
maps/               地图库（公开仓库与 npm 包只含 rpg_dungeon_2；维护者本地 13 张）
tests/              node:test 测试（数量以 `npm test` 输出为准）
tools/              verify-map、verify-mapset、hash-acceptance、showcase、extract-platform-fixture
.opencode/          项目级 OpenCode agent 配置（6 个 subagent，见 §11）
```

浏览器半侧构建产物是 `lib/client.js`（`window.__ModuleLoader__.load` IIFE，约 26 KB，React 由宿主提供）。

## 5. 对外能力

DSH 工具：

| 工具 | 能力 |
|---|---|
| `map` | status / query / card / near / search / where / build（截图建图） |
| `nav` | route / reach / nearest / why（默认使用 DYN 主角） |

CLI 分组：`init/import/build-image/vision/derive/finalize/verify`、`dyn *`、`var *`、`log *`、`manifest *`、`view/viewer/preview`、`rehash/validate/freeze`。

错误码：`MAP_*`、`FS_*`、`ERR_DYN_*`、`ERR_VAR_*`、`IMAGE_*`；未知错误为 `INTERNAL`。

## 6. 关键设计决策

- hash 只覆盖语义：`validation.json` / `README.md` / `preview.*` / `viewer.html` / `dyn/**` / `var/**` / `log/**` 不进 `files_hash`。
- BASE 不存运行时人物；主角与动态角色只进 DYN，静态 NPC 进 BASE/visual。
- DYN 提升到 VAR 必须显式 `dyn promote`（`--var` + `--when`），校验 BASE/region/derived 保留 ID，不自动改 BASE；`dyn demote` 只置 `last_known`。
- DYN 候选闸为四道纯函数（sensor / semantic / persistence / relevance），不写文件。
- LOG 追加写单文件 + `parts/` 分段；`log rotate` 切段后 `seq` 跨段连续，`log compress` 保留最近 N 段原文、压缩段写盘后逐字节校验；replay 为纯内存只读，`--context` 使用调用时 VAR 集合，不是历史快照。
- 视角层只做 canonical → 屏幕投影，不改 BASE/VAR/DYN/LOG；`RenderFrame` 仅由快照与显式选项决定，四视图共用同一套路线/实体/DYN 叠加。
- 外部服务必须懒解析：`apply()` 不固化 `approval`，每次请求实时 `ctx.get('approval')`，避免晚挂载导致 `FS_APPROVAL_UNAVAILABLE`；服务缺失仍 fail closed。
- 设置页 Remote 走 **strict 显式注册**，不用 `@Remote` 装饰器（TC39 语法，esbuild 与 Node 类型剥离都不支持）。描述符集中在 `admin-descriptors.ts`，Host 注册和浏览器 `$mount` 共用同一份；接收者只在实例上写 `typertRemote` 绑定，不依赖 Typert 运行时。
- 设置页接线必须经 `ctx.slots.inject`：槽位由 `sidebar.settings` factory 声明，直接 `register` 会抛错并让整条导航静默消失。接线放在 `src/client/wiring.ts`（无 React 依赖），与 Remote 挂载完全解耦。
- **槽位贡献必须是 React 元素**：DSH 用自己的渲染器 reconcile，组件返回 DOM 节点会在 reconcile 时抛错并被错误边界吞掉，界面整块空白。
- **Remote 命名空间是异步服务**：`$mount` 只授予端点，`remote.mapAdmin` 由子 fiber 随后提供。用 `ctx.inject` 等待 + `ctx.get` 轮询双路径，任一成功即 attach；超时给出具名失败，不无限转圈。
- 设置页是 DOM-only：React 只作为宿主提供的组件外壳（`useRef` + `useEffect` 挂载 DOM 树），页面本身不建 React 组件树。
- **样式只能读宿主主题变量**（`--dsw-alias-*` / `--dsw-static-*`），不得硬编码深浅色；主题自带 `body[data-ds-dark-theme]` 覆盖，跟随而不自行判断。
- loader 行必须是裸包名 `dsh-map`：DSH 只对裸包名扫描 `dsh.client`，写成 `dsh-map/plugin` 会让浏览器半侧静默不加载。
- 回滚由版本快照支撑：`save` 在内容变化时先把旧版本写入 `versions/`（每图保留最新 5 份），`rollback` 恢复出一个新版本并记录 `meta.parent_version`；已冻结（`completed`）、目标等于当前版本、或目标没有快照时返回 `restored:false` 并给出原因。
- 校验结果的 **skip ≠ fail**：`B-10`/`B-22` 属「未测量」（跑对应工具即通过），其余 skip 属「此地图无该特性」，两者与失败项分开呈现。

## 7. 已知限制

- **G21 只验证了地图的约四分之一，因此判 fail 而不是 pass**：G21 用独立像素测量裁决布局，但可靠测量的前提是 `overlap ≥ 35% 且 score ≥ 0.85`。实测 861 对里只有 33 对达标（3.8%），而这 33 对在空间上碎成 **23 个互不相连的分量**——最大的一簇只有 **11 帧**，占已放置 42 帧的 **26%**。`agreement = 96.97%` 说的是「这 11 帧内部的相对位置是对的」，不是「全图都对」。其余 31 帧的相互位置从未被独立测量验证，只由格子级边与闭环一致性支撑。G21 的三个条件（`agreement ≥ 0.95` / `coverage ≥ 0.03` / `framesCovered ≥ 0.60`）中，`framesCovered` 当前为 0.2619，所以 G21 fail。**这个 fail 反映的是采集覆盖不足，不是布局错误**（10 对已知真值的帧对，布局 10/10 正确）。提高 `framesCovered` 的唯一途径是补采更多相互重叠的帧，或接受更低的独立验证率。`interpret.json` 的 `world` 块给出 `agreement` / `coverage` / `reliable_pairs` / `total_pairs` / `measurable_pairs` / `frames_covered` / `largest_reliable_component` / `placed_frames`，读报告时不得只看 agreement。
- **帧覆盖只能按最大连通分量算，不能按「被任一条可靠边触及」算**：后者在真实数据上是 28/42 = 66.7%（会通过 60% 门槛），但它把「只和一个邻居比对过」的帧也算作已覆盖。可靠图碎成 23 个分量时，分量之间的相对位置完全没有被独立验证；G21 的设计目的是抓整体错位，所以采用最大连通分量（11/42 = 26%）。另外 `framesCovered` 的分母是**已放置帧**（42），不是全部帧（44）——两个未放置帧已由 G19 单独约束，重复计入会低估覆盖率。
- **可靠测量的门槛是测量可信度，不是答案过滤**：帧对必须 overlap ≥ 35% 且 ZNCC ≥ 0.85 才计入一致率，门槛只看测量质量、不看布局是否吻合。低于门槛的帧对既不判对也不判错，直接不计入分母（区别于「测了但判错」）。`interpret.json` 的 `deviations` 里每条都带 `overlap` / `score`，可据此复核这条规则没有被绕过。
- **`deviations` 是告知项，不参与 G21 判定**：记录布局与像素测量分歧超过 1 格、且测量本身可靠的帧对。移动任一帧都会改变其他所有帧的相对位置，而没有测量能判定哪一端错，因此只报告不修正。G21 只读 `worldAgreement` / `worldCoverage` / `worldFramesCovered`，deviations 非空不会影响 G21。
- **G21 fail 后地图不能 freeze**：本轮未实现任何放行机制，只记录三条出路——① 补采更多相互重叠的帧（唯一能真正提高独立验证率的办法）；② 把 `min_overlap` 降到 0.25（最大分量升到 33/42 = 79%，但 agreement 掉到 82.8%，G21 仍 fail，故不可行）；③ 接受并记录，emitBase 时把 `frames_covered = 0.2619` 写进 `base.ext.interpret`，freeze 走 `--allow-limited-coverage` 显式放行并写审计。
- LOG 按段保留，已支持 `log retention`（先按天归档，再按字节上限删除）、`log privacy`、`log days`、`log archive`、`log summaries`；摘要压缩已落地为「日归档 + 每日摘要」，30 天/5GB 保留策略可在 `log retention` 中配置。
- DYN 自动提升规则未实现；当前只有显式 `dyn candidates/promote/demote`。
- M6 核心视角层、Map Card V2 与单文件 HTML viewer 已完成，六种视图（含 `grid_fp` / `point_click`）齐备；默认 `preview` 仍是原 visual 合成，只有显式 `--view` 走 frame 渲染。
- **瓦片级单向未接入寻路**：`layers.one_way` 在 schema 和类型里都有字段，但网格 A*/JPS/HPA 只读 `walkable`。当前 13 张地图均未声明，属于「能力缺失但尚未触发」；schema 会对此报警告。
- **梯子层已实现**（S1）：`layers.ladders` 是位图，梯子格同时必须是 `walkable`（store 读写、`validateBase`、VAR 合并三处都强制），因此普通网格寻路天然能走梯子，不需要改 planner。`ladders` 已加入哈希前置内容——它决定哪些路线存在，所以地图要为其形状背书；无梯子层的地图哈希完全不变。所有哈希/写入面（load/save、freeze、rehash、migrate-layout、verify、MapSet manifest、validation-report、独立 verifier、hash-acceptance）统一走 `layersOf()` / `HASH_LAYER_ORDER`，不再手写三层。边界 seam hash 仍只看 `walkable/solid/terrain`：梯子是边界内部路线语义，可通行性由 walkable 决定。仅支持**双向**梯子；单向需要每格方向 + planner 读取，均未实现。
- **视觉标注对接契约**：`CaptureAnnotation` 报告屏幕像素 bbox + 置信度。S2 已实现投影侧：`projectLadderAnnotation()` 用 `coord.calibration` 把 bbox 投成格子、按置信度分档、丢弃越界/非走格/孤立梯子；`applyLadderTiles()` 同时写 `ladders` 与 `walkable`。像素空间必须等于 `coord.screen`，帧尺寸不符时整条标注拒绝（无缩放/偏移可依据）。视觉模块尚未产出该结构，故尚无真实截图链路。
- **token 遥测是唯一的查询写入**：每次 `map`/`nav` 调用向 `maps/<id>/log/tokens.jsonl` 追加一行（op/字符/估算 token/耗时/cache/algorithm），同进程内按地图串行；它不是 `log/events.jsonl`，不设门禁、失败只 warn。跨进程不承诺，仍遵循单写者。
- **selfcheck 是 smoke**：设置页自检跑 96²、1 条路线的 HPA，报告带 `scope:'smoke'`；G2 的 1024² p95≤20ms 门禁只在 `npm run bench:nav`，面板不会假装测过。
- **`one_way` 有三处同名字段，含义不同**（已核实，勿混为一谈）：`platform.one_way`（平台自身，13 张图 0 条使用）、`jump_link.one_way`（跳跃链接，`smb1_1_1` 有 137 条）、`layers.one_way`（瓦片层，未使用）。平台图**已经正确表达方向**——`jump_links` 是有向边（`from`→`to`），`computePlatformRoute` 逐条建成单向边；数据也自洽（274 条中 242 条成对互逆＝双向，32 条单向且 `one_way` 全为 true）。因此平台寻路不读 `link.one_way` 并不产生错误路线。
- 沙盒（`sandbox`）按 `grid2d` 处理，没有液体/伤害层。
- 导航已实现 A* / Dijkstra / JPS / Theta* / D* Lite / Flow Field / HPA*（缓存抽象图 + 门户链）/ 平台图 / 经验图 / CBS 多单位 / ORCA 局部避让 / 跨图传送路线 / 车道图；1024×1024 HPA p95 门禁由 `npm run bench:nav` 覆盖。CBS 超过 8 单位或扩展上限会自动降级为优先级规划。
- route cache 是进程内 LRU，不跨进程持久化；HPA 在窄走廊/复杂地形上会自动回退整图 A*。
- **版本快照有上限**：`save` 按内容哈希在 `versions/` 保留每图最新 5 份（含 chunks），更早的会被裁剪；`rollback` 只能恢复到仍保有快照的哈希，更早的版本只能从外部备份恢复。
- **无 VLM**：`vlm`/`onnx`/`transformers` 全库零命中，模型下载与本地推理属 G8 未开工范围。
- **发布物料部分补齐**：`LICENSE`（Apache-2.0）与 `CHANGELOG.md` 已存在，`package.json` 的 `license`/`repository`/`engines` 已填；仍缺 `NOTICE`、`PARAMS.md` 与安装/卸载脚本。第三方依赖（`sharp` 等）的许可声明尚未汇总。
- SQLite 后端支持同机多进程 `BEGIN IMMEDIATE` 写事务；仍禁止把数据库文件放网络共享或做多机共享。JSON 后端保持单写者。
- DYN 归档目前是快照表 `dyn_archive`，不包含 sprite 资产副本；跨机/跨会话归档留待后续。
- 历史回放不能还原当时的 VAR 激活快照。
- 设置页 token 统计是**估算**（CJK 每字 1、其余 4 字符 1），不是真实分词结果；记录里同时保存 `chars`，可用真实分词器重算。

## 8. 变更记录

### 2026-12-08

- **发布到 npm**：包名 `mapforge@0.2.2`。`dsh-map` 被 npm 判定与 `is-map` 相似而拒绝；
  插件 id、设置页 section、工具名、`dsh-map/*` 协议标识与地图根目录均未变。
- **地图冻结**：`rpg_dungeon_2` 冻结为 `status=completed`，freeze `sha256:e2e57699…`；
  冻结后重跑 `finalize` 重写 README/validation，发布基线三处同步。
- **peer 放宽**：`@deepseek-ai/dsh-tools` 从精确 `0.2.2-rc.1` 改为 `>=0.2.2-rc.1 <0.3.0`；
  DSH `0.2.2-rc.5` 不再以 incompatible 跳过插件。
- **Windows 健壮性**：`SafeFs.writeFileAtomic` 对 `EPERM`/`EBUSY` 做有界重试（4 次 / ~85 ms），
  覆盖杀毒软件占用临时文件的场景。
- **P1 质量债**：完成 13 项（查询索引补 routes/portals/lanes、卡面 requirements 展开、
  默认 focus 玩家、viewer 行合并、token 记账旁路、跨图 portal 复检、HPA 签名缓存、
  经验图单位统一、strictIds（默认关）、schema 13 条检查、hash_profile 严格化、
  deny 补 credentials.json、rollback 二次确认）。
- **E2E**：DSH `0.2.2-rc.5` 下从 registry 安装 `mapforge`，Tier 1 7/7、Tier 2 2/2。

### 2026-11-15

**S1：梯子层 + 视觉标注契约**

- `layers.ladders` 现在是真实可用的层：`MapStore` 读写 `ladders.bin`（位图，与 walkable 同编码），`attachBinaryLayers` 会写入引用，`save` 支持增量保留。
- **不变量**：梯子格必须是 `walkable`。读写两侧都校验——`load` 抛 `MAP_INVALID`（无 walkable 层 / 长度不符 / 某格非走），`save` 抛 `LADDERS_NOT_WALKABLE`。因为梯子格同时是走格，**普通网格寻路天然能走梯子，planner 零改动**。
- **哈希**：`ladders` 加入 `HASH_LAYER_ORDER` 前置内容。梯子决定哪些路线存在，地图需为其形状背书；无梯子层的地图哈希**完全不变**（缺层不贡献字节），实测 12 张图 content/visual/files/MapSet 全部未变。
- **schema**：`layers.ladders` 不再报「无人消费」警告（已实现）；`layers.one_way` 仍警告。
- **视觉标注契约**（`src/vision/adapters.ts`）：新增 `CaptureAnnotation` / `LadderObservation` / `BlockerObservation` / `PixelBox`，观测一律是**屏幕像素**，投到地图格由建图侧用 `coord.calibration` 完成。置信度分档 `ANNOTATION_CONFIDENCE`：`≥0.75` 自动、`≥0.5` 待审、否则丢弃，`annotationVerdict()` 提供分类。
- **仅双向梯子**：单向需要每格方向 + planner 读取，两者都不存在，不做。
- 新增 `tests/ladder-layer.test.ts`（7 条，含「加梯子会改哈希」「无梯子层哈希稳定」「非走格梯子被拒」「无 walkable 被拒」）与 `tests/vision-annotation.test.ts`（4 条）。
- 455 tests；`verify --all` 12/12；静态哈希未变。

**S2：标注 → 梯子投影管线**

- 新增 `src/vision/ladder-projection.ts`：`projectBox()` 把像素框投成格子范围（上边界 `ceil-1`，保证「刚好一格宽」不会多算下一格），`projectLadderAnnotation()` 汇总四条规则：置信度 `<0.5` 丢弃、越界格丢弃（不裁剪）、非 `walkable` 格丢弃、**整块连通梯子都不挨可走地面**则整块判为识别错误；重叠检测保留置信度最高者。
- **孤立判定按连通块**，不是单格：梯子是一段，几格互相支撑不代表能爬到任何地方；四邻接是对的，因为 planner 默认 `corner_cutting=false`，斜向可达必须先满足正交可走。
- **像素空间校验**：`coord.screen` 是校准所在像素范围。帧尺寸不符时整条标注拒绝并给出 warning，而不是用一个不存在的缩放/偏移把梯子投到错误位置。
- `applyLadderTiles()` 把瓦片同时写入 `ladders` 与 `walkable`，并保留已有梯子层（可选第三参数），尺寸不符直接抛错。
- 导出到 `src/index.ts`（`lib/index.js` 对外库入口），视觉模块可直接 import 契约与投影函数。
- 新增 `tests/ladder-projection.test.ts`（19 条）；8 条规则逐条变异验证，均能被测试抓到。
- 474 tests；`verify --all` 12/12；静态哈希未变。

**P0：层包统一与哈希面补全**

- 根因：S1 把 `ladders` 放进哈希前置内容后，只改了 `load`/`save`。`freeze`/`rehash`/`migrate-layout` 仍先 `remove(chunks/)` 再只写三层，会物理删掉 `ladders.bin`；`freeze_hash` 又按三层计算，而 `load` 按四层校验——**冻结一张梯子图会直接把它变成不可加载**。
- 新增 `src/map/layers.ts` 的 `layersOf(loaded)`，作为唯一取层入口。`freeze`/`rehash`/`migrate-layout`/`verify`/`manifest`/`validation-report`/CLI `validate` 全部改走它；`validate.ts` 删掉会过滤未知层的 `binariesOf`。
- 不变量下沉：`ladderViolation()` 定义「梯子必须是 walkable 子集」，`MapStore` 的 load/save 与 `validateBase` 共用；`mergeVarSet` 现在会把 ladders 交给 `validateBase`，VAR 补丁把梯子格改成非走会抛 `ERR_VAR_TARGET`。`verify` 把矛盾报告为 `MAP_INVALID` issue，而不是抛出中断整轮校验。
- `tools/verify-map.mjs`（零依赖验收脚本）补 `ladders` 读取与层顺序；顺手修正它一直用 `visual-hash/1` 的漂移——此前它对任何带 visual 的地图都报假 `FILES_HASH_MISMATCH`。
- `tools/hash-acceptance.mjs` 增加「改一个梯子 bit 必变 hash」断言。
- `hashSpec()` / 地图 README / AGENTS / README 的层说明补 ladders，并明确 seam hash 不含 ladders。
- 新增 `tests/layer-surface.test.ts`（10 条）：save→load、freeze→load、rehash、migrate-layout、MapSet、validation-report、两处篡改、VAR 合并拒绝、独立 verifier 常量防漂移。5 条结构变异（freeze/verify/layersOf/validateBase/manifest 各退回三层）全部被测试抓到。
- 484 tests；`verify --all` 12/12；`verify-map`/`hash-acceptance`/`manifest verify` 通过；12 张图哈希未变。

**缓存：命中必须返回与 miss 相同的答案**

- 根因是缓存只存 `{path, cost}`：命中时 `steps` 用 `path.length`（多一步）、地标置空、算法写死 `astar`、失败原因写死 `NO_PATH`。
- entry 改为存完整语义结果（found/path/cost/steps/landmarkIds/algorithm/theta/reason）；命中时按当前 index 解析地标 id，解析不到即按 miss 重算并覆盖。
- key 增加 `theta`/`hpa`/`jps`/`landmarkLimit`，并使用**有效** `corner_cutting`（`input ?? map rule`），与传给 planner 的值一致。此前省参时 key 说 false、planner 用地图规则，显式 `corner_cutting:false` 会误命中地图规则为 true 的答案。
- `routeText()` 由 miss 与 hit 共用；`meta.reason`/`meta.algorithm` 不再走默认值。
- 测试：default/theta/JPS/landmarks 四组各 miss→hit，除 `cache` 外 text+meta 全等；另测「地图规则 true 时隐式与显式 false 不碰撞」。6 条变异全部被抓到。

**DYN 主角交互**

- `resolveInteraction` 内部重建静态 `MapIndex`，丢了 DYN facts，导致默认 `at`（世界主角 C1）报 `UNKNOWN_ID`。
- 增加可选 `{ index }`，`nav` 传入已构建的 DYN-aware index；`pickHotspot` 本来已支持注入。
- 新增 `tests/interact-dyn.test.ts`（默认 C1 / 显式 C1 / 静态 S1）。

**DYN 健康三态与 selfcheck 口径**

- `probeDynState()` 区分 `missing | ok | error`。overview 的 dyn 健康项在损坏时 `ok:false` 并给出首个错误；detail 增加 `dyn.error`，设置页显示「读取失败: …」而不是 `none`；B-25 在 `dynError` 时 fail 并带真实原因，不再 skip 成「no dyn/state.json」。
- LOG 健康项同样计入 `loadLogEvents().issues`，不再在有解析问题时显示 ok。
- selfcheck 报告与 nav entry 增加 `scope:'smoke'`，detail 明写「96² smoke；G2 1024² p95≤20ms 未测，跑 `npm run bench:nav`」；设置页诊断页显示同一句话。HTTP 自检不跑 1024²。
- 测试：坏 `dyn/state.json` 与坏 `dyn.sqlite` → health fail + detail error + B-25 fail；scope/detail 断言；4 条变异全部被抓到。

**token 串行、文档与卫生**

- 新增 `src/map/append-queue.ts`，LOG 与 token 追加共用同一个 per-key 队列；并发追加不再可能交错成半行。`token-accounting` 的注释改成「await 是为了面板立即可见，失败只 warn」，不再声称不延迟。
- README 的只读措辞改为「不修改 BASE/VAR/DYN 及 `log/events.jsonl`；仅向 `log/tokens.jsonl` 追加遥测」；删除两处硬编码测试数；补全 `map`/`nav` 的 op 表、未实现 op 说明、单向平台/梯子/移动平台说明。
- 设计文档 §7.10 按实际实现改为「原始观测 per-call，turn 聚合由读取侧完成」。
- `test-resources/` 已从全部提交历史移除（其中 10 张是第三方游戏截图），仓库不再包含该目录；工作副本中的截图仅本地使用，`.gitignore` 整目录忽略。`progress.md` 已按决策删除。
- 493 tests；`verify --all` 12/12；静态哈希未变。

**批次 7：审计发现的 P1/P3 修复**

- **7.1 Host freeze 返回值**：`MapAdminActions.freeze` 原本用 `content + dyn_hash` 重算冻结哈希，而 store 写入的是 `content + visual`（无 visual 时等于 content）。面板显示的值既不是文件里的，也不是文档定义的，DYN 演员移动还会让它变。改为返回 `frozen.meta.freeze_hash ?? frozen.hash`，并删除不再需要的 `freezeHash`/`loadDynState` 引用。
- **7.2 截图计划写盘**：`planImport` 的截图分支调用 `buildImageMap`，会写出 `probe_<id>` 的 13 个文件。新增 `BuildImageOptions.dryRun` + `BuildImageResult.persisted`；dry-run 只算 content hash，跳过 `save`/`writeDynState`/`writeVisualArtifacts`/`finalizeMap`/`updateVisualManifest`。`map({op:"build"})` 不传该参数，行为不变。
- **7.3 经验路线**：分支判断用的是已默认成 4 的 `landmarkLimit`，永远为假，导致有经验图也从不使用、`meta.experience` 永远 `null`。拆出 `explicitLandmarks`（请求语义）与 `landmarkLimit`（planner 参数）；经验分支在缓存命中时仍执行，经验答案不写缓存（图不在 key 里）；`meta.experience` 用 `NO_GRAPH` / `LANDMARKS_REQUESTED` 区分未使用原因。
- **7.4 平台 fail-closed**：`linkUsability()` 在搜索前剔除 `requires` 不满足、`dy > maxJumpHeight`、`|dx| > maxJumpDistance` 的边，结果带 `rejected:[{from,to,reason,detail}]`；`nav` 支持 `abilities` 覆盖。`clearance` 不参与判定（单个数字无法判定弧线是否穿地形），README 写明。真实 `smb1_1_1` 仍是 S1→G1 35.4t / 21 jumps，零拒绝，并新增回归断言防过度过滤。
- **7.5** 删除 `progress.md`。
- **7.6 DYN 三态**：`detail.dyn.status` 为 `missing|ok|error`，`present` 仅在 `ok` 时为 true；设置页按 `status` 分支，坏后端显示真实错误而不是 `none`。
- **7.7 bench 口径**：无预算项输出 `INFO` 而不是 `PASS`（JPS 1024² 约 5 秒也会显示 PASS）；退出码只看有预算的 HPA。
- 新增 `tests/host-freeze-hash.test.ts`、`tests/image-dry-run.test.ts`、`tests/nav-experience-integration.test.ts`、`tests/platform-reference.test.ts`，扩展 `platform`/`host-admin`/`nav-bench` 测试。
- 515 tests；`verify --all` 12/12；`verify-map`/`hash-acceptance`/`manifest verify` 通过；12 张图哈希未变。

**批次 8：语义修正与测试真实性**

- **8.1 abilities 默认值**：`options.abilities ?? rules.abilities ?? []` 在 `rules.abilities`（可选）缺省时落到空集，把 `requires:['jump']` 的边全判死，合法地图整图失去路线。`resolveAbilities()` 改为 `override → rules → profile`，并区分「未声明」（`undefined`，不判 `requires`）与「声明为空」（`[]`，fail-closed）。
- **8.2 LOG 三态**：`LogBundle.status` 为 `missing|ok|error` 并带 `error`；新增 `probeLogEvents()`，抛错不再被 `.catch(()=>undefined)` 吞成「没有」。`detail.log` 按 `status` 渲染；B-26 在 `logError` 时 fail 而不是 skip。`present` 不从 `status` 推导——列出目录就抛错时文件存在但无可读内容。
- **8.3 经验原因**：`NO_GRAPH` 原本在读取之前就写入，导致「有图但目标不可达」也报「没有图」。改为读取前为 `null`/`LANDMARKS_REQUESTED`，读到空图才 `NO_GRAPH`（带真实 nodes/edges），解析失败为 `GRAPH_UNREADABLE`。
- **8.4 rejected 体积**：成功路径返回 `rejectedSummary:{count,reasons}`，失败路径保留全量逐条——成功时逐条列表会随 274 条边一起进答案并计 token。
- **8.6 回归测试真实性**：`platform-reference.test.ts` 原本加载 gitignored 的 `maps/`，在干净 checkout 静默 return（假绿）。改为提交 `tests/fixtures/platform-smb1_1_1.json`（65 平台 / 274 边），新增 `tools/extract-platform-fixture.mjs` 可再生；已在无 `maps/` 的目录验证 3/3 执行通过。并加 fixture 自检（尺寸/边数/每条边都带三项约束），防 fixture 漂移削弱断言。
- **8.5 dry-run 措辞**：README 改为「不写地图目录」并说明计划里的 hash 是**新图** content hash；`BuildImageResult.hash_scope: 'fresh-map-only'`；计划文本打印 hash 前缀与适用范围。实测 dry-run 不产生 `.audit/` 事件（审计只在写入/审批时触发），故无需「审计日志除外」的例外。
- 新增 `tests/log-health.test.ts`；扩展 `platform`/`nav-experience-integration`/`image-dry-run`/`host-admin` 测试。
- 528 tests；`verify --all` 12/12；`verify-map`/`hash-acceptance`/`manifest verify` 通过；12 张图哈希未变。

**批次 9：让门禁与日志重新可信**

- **T9.1 门禁四态**：`CheckStatus` 加 `unmeasured`，schema 升 `dsh-map/validation/2`。五项自证检查不再 pass：B-02 只证明矩阵可逆（无校准 skip、奇异矩阵 fail 而非抛错）、B-06 用派生 chokes 自证（无 golden 配置）、B-11 把层字节当内存、B-17/B-18 原本恒 skip。`admin.detail` 暴露 `unmeasuredDetails`；设置页按 status 分组，删掉硬编码的 `UNMEASURED_CHECKS`。12 张图这五项无一条 pass；`demo_rooms` unmeasured=3；四态之和等于检查数。
- **T9.2 冻结前置**：`freeze` 现在读 `validation.json`——缺失 `VALIDATION_MISSING`、内容哈希/代码哈希不符 `VALIDATION_STALE`、`summary.fail>0` `VALIDATION_FAILED`，错误带 `Next:`。新增 `code_hash`（`validation-report.ts`/`coord.ts`/`validate.ts` 的哈希），由 `build.mjs` 注入产物、测试从磁盘同配方计算。`verify` 增加独立 `validation:{status,code_hash,report_hash_match}` 字段，不塞进 `FileIssue`；CLI 打印 `VALIDATION STALE`，`--strict-validation` 才 exit 1；`verify --all` 声明「只校验哈希与文件完整性」。12 张图仍 12/12 OK 且各打印 STALE（报告早于 `code_hash`）。
- **T9.7 脏块写盘**：`writeFiles` 不再先删 `chunks/`；每块编码后按哈希跳过未变块；`meta.json` 提交后才做 orphan sweep。删层时用 `base.layers` 推导存活块集合（原来会留下旧条目导致 sweep 无事可做）。改 1 格只写 1 个块文件；内容不变时零块写入。
- **T9.3 HPA 拼缝**：尾段未 reverse 导致路径不到 goal（成本却接近，故此前未被发现）；拼接后校验终点/相邻性/grid4 无对角/不穿墙，失败回退并记 `fallbackReason`。簇内规划器、直线捷径、对角桥三处硬编码 `grid8`+切角已改为跟随 `movement`/`cornerCutting`；缓存键加入两者并刷新 LRU。
- **T9.4 截断诚实**：每簇 6 portal 上限原先静默丢弃（512² 稠密图 256/256 簇触顶）。改为统计 `droppedPortals`/`truncatedClusters`，任一触顶即回退 `portals-truncated`。bench 采样默认 100、每次校验终点（`wrongEndpoint`）、p95 改 nearest-rank（`floor` 时 n=12 实际取到最大值）、无预算输出 INFO。
- **T9.5 保留边界**：`partsOnly` 从 `rel !== 'events.jsonl'` 改为 `kind === 'part'`——`days/` 归档不再被当可删项。归档失败不再被 `.catch` 吞掉，改为中止且不删任何东西。报告拆 `kept_parts`/`kept_days`。
- **T9.6 日志自愈**：rotate 在崩溃窗口（part 已写、active 未清）会重复写导致 seq 重复并使后续 rotate 永久失败，现于校验前完成截断；compress 对已存在的压缩目标先解码比对，一致则只补删除、不一致则拒绝覆盖；同日归档改为按 seq 合并；新增 `mapforge log repair <id> [--apply]`，默认 dry-run，只删重复、报告 gap、冲突时停下等人判断。
- **T9.8 三处小修**：`pickHotspot` 在 verb 不匹配时返回 `null`（原来返回目标，`verb:"open"` 能命中只有 `look` 的门），`resolveInteraction` 改为 `VERB_UNSUPPORTED` 并仍列出目标；`--dedup 100` 真正关闭 histogram 捷径（新增 `allowBonus`，抽出 `dedupOptionsFor`）；DYN 只读改用 `immutable=1`（实测 `readOnly`+`query_only` 在 WAL 下仍会创建 `-wal`/`-shm`），失败回退普通只读并关闭泄漏的句柄。
- 新增 `tests/validation-freeze.test.ts`、`tests/cli-validation-scope.test.ts`、`tests/log-heal.test.ts`；扩展 `validation-report`/`admin-validation`/`chunk-store`/`nav-hpa`/`nav-bench`/`log-retention`/`platform`/`interact`/`dedup`/`dyn-sqlite`/`cli-log`/`host-admin` 等。
- 580 tests；`verify --all` 12/12；`verify-map`/`hash-acceptance`/`manifest verify` 通过；12 张图哈希未变；bench HPA p95 14.6ms。

### 2026-11-14

本节按发生顺序记录同一天的 G7 工作；`#8` 是最终状态。

#### #1–#5 设置页落地（commit `3584a6c`）

- Host 侧 `mapAdmin` Typert Remote，走**显式 strict 注册**——描述符集中在 `src/host/admin-descriptors.ts`，Host `ctx.typert.register` 与浏览器 `ctx.remote.$mount` 共用同一份。11 个端点：`overview/maps/detail/card/preview/planImport/commitImport/rollbackTargets/rollback/freeze/selfcheck`。
- `src/host/admin-remote.ts` 的 `MapAdminService` 在实例上写 `typertRemote` 绑定（`service === instance`、`serviceKey`、`namespace`），不引入 `TypertRemoteService`，因此本包对 Typert 零运行时依赖。
- 浏览器半侧 `src/client/`：DOM-only 设置页，注册 `settings.section`（id `dsh-map`）；方法返回 `RemoteResult<T>`，在一处解包。
- 导入两段式：`planImport` 只解析并登记 15 分钟单次票据，`commitImport` 重新解析后写入；路径相对已批准输入 root。
- 回滚由版本快照支撑：`save` 在内容变化时把旧版本写入 `versions/`（每图保留最新 5 份），`rollback` 恢复成新版本并记录 `meta.parent_version`；冻结图、目标等于当前版本、或目标无快照时返回 `restored:false` 与原因。
- 打包：`build.mjs` 用现有 esbuild 产出 `lib/client.js` 的 `window.__ModuleLoader__.load` IIFE，未引入 tsdown；`package.json` 增加 `exports["./client"]` 与 `dsh.client`；**loader 行必须是裸包名 `dsh-map`**，否则浏览器半侧不加载。
- 模型下载整块不渲染（留 G8/VLM）；四点标定留到下一轮。
- 新增 `tests/host-admin.test.ts`、`tests/host-remote-contract.test.ts`、`tests/client-bundle.test.ts`。

#### #6 导航条目不出现（commit `1d2b67a`）

- **真实 Bug**：原实现把 `settings.section` 的注册包在 `ctx.inject(['remote.mapAdmin'], …)` 里，且漏掉了 `ctx.slots.inject`。DSH 的 `SlotCore.register` 在槽位未声明时抛 `slot "settings.section" is not declared`，异常发生在 `apply` 内，整个导航条目静默消失。
- 修复：`src/client/wiring.ts` 用 `ctx.slots.inject` 等声明后再注册，**分区注册与 Remote 挂载解耦**；Remote 失败只让页面显示错误，条目仍在。
- 补齐 `src/client/locales.ts`（`zh`/`en`）、`settings.section.icon`、导航位置 `order: 20`。
- 新增 `tests/client-page.test.ts`；`tests/client-bundle.test.ts` 改为断言 bundle 里确实存在 `slots.inject`。

#### #7 内容空白 + A 项收尾（commit `d24abd0`）

- **第二个真实 Bug**：槽位图标返回 DOM 节点，而 DSH 用 React reconcile，非元素会在 reconcile 时抛错并被错误边界吞掉。图标改用 `createElement('svg', …)`。
- 命名空间等待改为 `ctx.inject(['remote.mapAdmin'], …)` → `page.attachRemote(remote)`，命名空间撤回时退回 connecting。
- 新增**真实渲染测试** `tests/client-render.test.ts`（devDependency `react@18.3.1` + `jsdom` + 官方类型包）：真实挂载组件，断言图标产出 `<svg>`、页面内容可见、重复挂载不重复渲染。
- A 项收尾：`src/config.ts` 配置校验（未知字段/非法值抛 `ConfigError` 并指出字段）；轻量/高级模式（`MODE_TABS`，默认 `lite`，设置页可即时切换）；`src/map/token-observer.ts` + `src/tool/token-accounting.ts` 记录 token 与耗时到 `maps/<id>/log/tokens.jsonl`，**只记录不设门禁**。
- 删除 `src/client/react.d.ts`，改用真实 `@types/react`。
- B-10 加载测量从三次取最优改为五次取最优（并发下三次可能全落在 I/O 抖动窗口）。

#### #8 一直连接（commit `2672016`）

- **第三个真实 Bug**：`ctx.inject` 回调读到 `namespaceCtx.remote.mapAdmin` 为 `undefined` 就 `return`，永不重试。依赖等待只保证服务存在，不保证这一刻可读。
- 修复：两条独立读取路径（依赖等待 + 150ms 轮询 `ctx.get`），任一成功即 attach，且只 attach 一次。
- 一个转圈拆成三种明确结果：`$mount` 拒绝 → 报 Host 错误；`$mount` 不返回 → 5s 后提示「授权耗时异常」；命名空间始终不出现 → 15s 后失败并说明卡在哪一阶段。连接期间显示阶段与已等待秒数。

#### #9 按钮黑底 + 失败项不可读（commit `ef15e77`）

- **第四个真实 Bug**：样式表读 `--dsh-button`、`--dsh-border` 等变量，但 DSH 真实前缀是 `--dsw-alias-*` / `--dsw-static-*`。所有查找落空，CSS 落到硬编码的 `#2a2a2a` 深色兜底，浅色主题下变成黑块。
- 全部改用真实主题变量（`bg-layer-1/2/3`、`label-primary/secondary/tertiary`、`border-l1/l2/l3`、`red-600`/`amber-500`/`green-500`）；顺手修正两个写错的色阶（不存在 `yellow-*`、`green-600`）。主题自带深色覆盖，**跟随 DSH 主题而不自行判断明暗**。
- 失败项原本只显示裸 ID（`B-12`）。报告的 `name`/`metric`/`expected`/`details` 在 Host 层被丢弃，现全部透传并渲染成行；跳过项同样处理。
- 预览两个问题：被追加到分区最后（被 220px 滚动区推出视野）、容器写死 `background:#111`（深色线条配深底）。改为紧跟地图卡片、容器用主题层、并显示「视图 / 尺寸 / 图元数」。
- 新增 `tests/client-styles.test.ts`：样式表引用的**每个** CSS 变量必须存在于宿主主题（清单从 `dsh-client-ui-theme` 抄录并注明来源）、禁止 `--dsh-` 前缀、禁止硬编码深色背景。

#### #10 B-12 误报（commit `7e5f2c3`）

- **第五个真实 Bug**：`B-12 readability and audit` 需要 preview/README 路径，而 `runValidationReport` 把「路径缺失」当作「文件不存在」。只有 `mapforge finalize` 传了这两个路径，设置页没传，于是正常地图被判定 `preview=false`。
- 修复：`detail()` 自行解析 `join(dir,'preview.png')` / `join(dir,'README.md')`，不信任调用方。实测 `demo_choke`、`rpg_dungeon_2`、`smb1_1_1` 全部 `fail=0`。
- UI 三态分离：**失败项**（红色、展开）／**未测量**（B-10、B-22，折叠）／**跳过**（此地图无对应特性，折叠）。原先 1 个假失败 + 12 个不适用被呈现为 13 个问题。
- 新增 `tests/admin-validation.test.ts`：有交付物时 B-12 必须 pass，**无交付物时必须真的 fail**（防止写成永不失败的断言）、检查项只出现在一个列表、每条失败都带 metric 或 details。

#### 本轮验证手段的补强

五个 Bug 全部在「单元测试全绿」时存在，因此这一轮补的不只是功能，还有**能失败的门禁**：

| 测试 | 防什么 | 变异验证 |
|---|---|---|
| `tests/client-render.test.ts` | 返回 DOM 节点而非 React 元素 | 改回 DOM 节点 → 2/4 失败 |
| `tests/client-styles.test.ts` | 写错主题变量名 | 改回 `--dsh-button` → 3/5 失败 |
| `tests/admin-validation.test.ts` | 伪造失败项 | 移除路径修复 → 2/4 失败 |
| `tests/client-page.test.ts` | 只尝试一次就放弃 | 移除两条 attach 路径 → 1 失败 |

### 2026-11-12

- DYN 恢复 SQLite 默认后端：`dyn.sqlite`（WAL、`BEGIN IMMEDIATE`、乐观版本、持久幂等），JSON 保留为导入/导出；新增 `dyn_conflicts` 冲突表和 `dyn_archive` 归档表。
- 新增 `mapforge dyn archive <id> [--clear]`、`mapforge dyn conflicts <id>`；`rpg_dungeon_2` 已迁移到 SQLite，`dyn_hash` 保持 `sha256:0aae90f6…`。
- 新增 `dsh.plugin.json`（附录 A.1），与 `cordis.patch.yml` 并存。
- 工具面收敛为 `map` / `nav`；`map_image` 合并为 `map({op:"build"})`。
- 六视图完成：新增 `grid_fp`（网格第一人称：墙/地面/hotspot）与 `point_click`（region 房间 + 邻接线 + hotspot 框）；viewer 默认输出六视图。
- 新增 `src/map/interact.ts` 与 `nav({op:"interact"})`：mouse/graph/proximity/raycast 四种交互解析；B-14/B-15 由 skip 改为真实校验。
- 新增 `src/nav/cache.ts`：进程内 LRU route cache，key 绑定 base/VAR/DYN hash、movement、corner cutting、端点；`nav` route 返回 `cache: hit|miss`。
- 新增 `src/nav/hpa.ts`：大图（≥128×128）分层寻路，簇链 + 走廊内 A* 精化；`route` 返回 `algorithm: astar|hpa`，小图自动回退 A*。
- 新增经验图：`src/nav/experience.ts`（节点/边/RouteCase、指数平滑学习、profile 容差与风险阈值、失效/剪枝）+ `src/map/experience-store.ts`（`maps/<id>/nav/experience.json`）；`nav({op:"route"})` 在满足硬约束与容差时优先经验路，返回 `experience_used`。
- 新增 CLI：`mapforge nav learn <id> --file PATH`、`mapforge nav experience <id> [--prune]`。
- LOG 保留策略：`src/map/log-retention.ts` 提供按天/按字节保留、隐私扫描、UTC 日归档路径；新增 `mapforge log privacy|retention|days`；`loadLogEvents` 支持只读单个分段。
- G2 导航补全：`src/nav/jps.ts`（JPS，允许切角时自动启用，与 A* 代价一致）、`src/nav/theta.ts`（Theta* any-angle，视线可达时直连父节点）、`src/nav/dstar.ts`（D* Lite 动态重规划，`updateCell`/`moveStart`/`replan`）、`src/nav/flow.ts`（Dijkstra 距离场 + 逐格方向，`nav({op:"field"})`）；`route` 现在按规模与配置选择 JPS/HPA/A*，`theta:true` 可启用 any-angle。
- LOG 保留与归档：`src/map/log-retention.ts`（按天/按字节保留、隐私扫描、UTC 日桶）+ `src/map/log-archive.ts`（`log/days/YYYY-MM-DD.jsonl`、`log/summaries/YYYY-MM-DD.json`、`events_hash`、日汇总指标）；`log retention` 会先归档再删除过期分段；新增 `mapforge log archive|summaries`；`loadLogSegments` 把 `days/` 纳入读取顺序，`log verify` 报告归档天数。
- G2 剩余补齐：`src/nav/multi.ts`（CBS 冲突树 + 时空约束低层 A*，超限降级优先级规划）、`src/nav/orca.ts`（2D ORCA 半平面 + 线性规划，`orcaSimulate` 含墙面滑动）、`src/nav/cross-map.ts`（跨图传送图 + 分图 A* 合并，条件不满足返回 `REQUIREMENT`）、`src/nav/lane.ts`（车道图最短路径，支持按 lane id 或坐标）、`tools/nav-bench.ts`（`npm run bench:nav`，1024² HPA p95 门禁）。
- HPA 重写为缓存抽象图（门户按开放段两端、簇内 LOS 边缓存具体路径），1024² p50 约 9ms、p95 约 12ms；JPS 跳跃改迭代后 1024² 从 8s 降到 50ms（开阔图）。
- 视觉适配层：`src/vision/adapters.ts` 定义 `CaptureAdapter` / `ReflexAdapter` 与 `CAPTURE_UNAVAILABLE` / `INPUT_UNAVAILABLE` 降级。
- 380 tests。

### 2026-11-10

- M6 UI：Map Card V2（`VIEW` 行 + `map({op:"card"})` 的 `view` 覆盖）、单文件 HTML viewer（`mapforge viewer`，四视图/平移缩放/图层开关）、`data-layer` SVG 标记；278 tests。
- M6 核心视角层：`src/view/` 的 `ViewProfile`、`RenderFrame`、四视图投影（top_down/isometric/hex/side_view）、确定性 SVG；新增只读 `mapforge view` 与 `preview --view`；修复 `defaultProfile` 对 `isometric2d` / `hex2d` 的默认 profile；275 tests。
- LOG V2 轮转/压缩：`log rotate/compress/segments`；分段 `parts/part-NNNNNN.jsonl`，跨段 seq 连续；zstd 压缩（无 zstd 回退 gzip），写盘后解压逐字节校验；`list/tail/replay/metrics/verify` 自动读取全部分段；266 tests。
- 修复插件审批时序 Bug：`apply()` 改为懒解析 approval，新增 3 条回归测试（晚挂载可写、双主角报 `IMAGE_MULTIPLE_PLAYERS`、无服务仍 fail closed）；262 tests。
- `rpg_dungeon_2` 升级到 `dyn/2`（rev=2，`dyn_hash=sha256:0aae90f6…`）；静态 hash 不变。
- 真实 DSH Web 联调环境补齐：`.dsh-dev` 安装 commandcode provider、模型配置与凭证。

### 2026-11-09

- DYN → VAR 提升/降级：`dyn-promote.ts`、`dyn candidates/promote/demote`。
- LOG replay 支持 VAR 上下文与只读路线查询；`log replay --context/--from/--to`。
- DYN 运行时硬化：`DynWriter`、`dyn sweep`、四道候选闸。
- 截图建图错误码统一为 `IMAGE_*`。
- 既有地图 `validation.json` 统一重算到 B-26。

### 2026-11-08 及之前

- BASE/VAR/DYN/LOG V2、WorldSnapshot、B-23/B-24/B-25/B-26。
- 视觉建图、文件导入、查询/导航、Map Card、DSH 插件与安全边界。

## 9. 验证命令

```powershell
npm test
npm run typecheck
npm run build
node lib/mapforge.js verify --all
node lib/mapforge.js dyn verify rpg_dungeon_2
node lib/mapforge.js log verify rpg_dungeon_2
node lib/mapforge.js manifest verify
node tools/hash-acceptance.mjs maps/rpg_dungeon_2
```

## 10. 下一步

按「真实危害」排序，均已核实代码状态：

1. **梯子接真实视觉模块**：S1（层读写/不变量/哈希/标注契约）与 S2（像素投影、置信度分档、越界/非走格/孤立校验、写两层）已完成。剩余依赖视觉模块输出 `CaptureAnnotation`（像素空间须等于 `coord.screen`），然后在截图建图链路里调用 `projectLadderAnnotation` + `applyLadderTiles` + `MapStore.save`。S3（单向梯子）暂不做：需要每格方向 + planner 读取。
2. **发布物料**：`LICENSE`（Apache-2.0）与 `CHANGELOG.md` 已补齐，`package.json` 的 `license`/`repository`/`engines`/`author` 已填、`private` 已移除；仍缺 `NOTICE`（第三方许可汇总）与 `PARAMS.md`，`tools/` 仍无安装/卸载脚本。零风险，但宣布可安装前必须补齐。
3. **G8 soak 门禁**：`2h soak 0 崩溃`、`FPS 下降 ≤3%`、`内存 ≤250MB` 均未验证。本轮五个 Bug 都是「测试全绿但真实环境出错」，长跑是唯一能覆盖这类问题的门禁。设置页新增约 1.8k 行，更需要这条门禁。
4. **画布四点标定**（导入向导的交互部分，本轮延后）。
5. **版本快照保留策略**：快照已实现（`versions/`，每图最新 5 份），但更早的版本会被裁剪、且快照只覆盖 `hash/2` 图；是否需要更长的保留期或分层归档，留待真实使用反馈。
6. **VLM**：全库零实现（`vlm`/`onnx`/`transformers` 均无命中），需引入模型依赖与离线分发策略，建议**单独排期**而非与其他项混做。
7. **移动平台**：设计 §1.14.3 的时间窗图，当前零实现（`moving_platforms` 尚未进入代码/schema，13 张图也未使用）。实现前不要顺手给 `layers.one_way` 加消费方——那需要第二轮哈希/存储/校验改造，不能混在缓存或文档修复里。

## 11. 项目级 OpenCode subagent

`.opencode/opencode.jsonc` 定义 6 个 subagent，用于把独立任务并行分派。**它们靠权限 glob 隔离写入范围**，不是靠约定。

| agent | 可写范围 | 职责 |
|---|---|---|
| `map-nav` | `src/nav/*`、`tests/nav*` | A*/JPS/HPA*/Theta*/D* Lite/flow/CBS/ORCA/跨图/车道 |
| `map-client` | `src/client/*`、`src/host/*`、`src/config.ts`、`src/plugin.ts`、`src/tool/*` + 对应测试 | 设置页、Remote、工具面、插件入口 |
| `map-core` | `src/{map,core,query,card,view,image,import,vision,security,cli,fixtures,types}/*`，`tests/*` 扣除已被占用前缀 | 数据层主体 |
| `map-package` | `package.json`、`build.mjs`、`tools/*`、`LICENSE`/`NOTICE`/`CHANGELOG.md`/`PARAMS.md` | 发布物料 |
| `map-docs` | `README.md`、`PROJECT_OVERVIEW.md`、`AGENTS.md`、设计文档 | 文档 |
| `map-reviewer` | **无**（`edit` 全禁）| 只读审查 |

三条硬约束：

1. **所有 worker 禁止 `npm run build` 与 `git commit`**：`lib/` 是单份产物，提交是主 agent 的职责。
2. **两个共享汇点不属于任何 worker**：`src/index.ts`（barrel 导出，每个区域都会追加）与 `src/map/types.ts`（被 14 个目录引用）。它们由主 agent 改，避免跨区接口漂移。
3. **`map-core` 的 `tests/*` 是「先授权再收窄」**：因为 OpenCode 权限是**最后匹配生效**，`tests/*` allow 必须排在 `tests/nav*` 等 deny 之前。

已验证（临时脚本，未入库）：41 条权限用例 0 失败；135 个源文件与 97 个测试文件**零重叠**；三个共享汇点无人可写；配置通过官方 schema 校验（6 个 agent、0 字段问题）。

使用方式：主 agent 一次 `subagent(background: true)` 并发发起；全部回报后由主 agent 统一 `node build.mjs` + `npm test` + 提交，需要时再派 `map-reviewer` 审查合并后的 diff。
