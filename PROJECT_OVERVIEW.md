# dsh-map 项目总览

最后更新：2026-11-10
适用范围：`D:\opencode\MAP`
维护规则：功能、接口、目录结构变化后同步本文档；用户文档见 `README.md`，硬规则见 `AGENTS.md`。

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
- 不引入 SQLite；DYN 不用常驻进程，TTL 通过 `dyn sweep` 落盘。

## 3. 当前状态

- 地图：12 张；`verify --all` 12/12 OK，validation 统一到 B-26（无日志时 B-26 skip）。
- DYN 默认后端：本地 SQLite（WAL），`maps/<id>/dyn/dyn.sqlite`；JSON 保留为导入/导出兼容格式。
- 测试：**426 tests 全绿**；typecheck、build、`manifest verify`、`hash-acceptance` 通过；`npm run bench:nav` 的 1024² HPA p95 门禁通过。
- G7 设置页：Host `mapAdmin` Typert Remote（显式 strict 注册）+ 浏览器 `settings.section` 五标签页；两段式导入；模型下载与四点标定明确不在本轮。
- hash profile：`dsh-map/hash/2`；MapSet `set_hash=sha256:902aa969…`，`manifest_hash=sha256:f076b94d…`。

旗舰地图 `rpg_dungeon_2` v12：

```text
14x18, tile 64, canvas 896x1152, game=rpg_maker_vxace_dungeon
coverage canvas 1 / content 0.798 / walkable 0.617
4 regions, 7 chokes, 1 route
C2 (8,15) 静态 NPC；C1 主角在 dyn @ (1,3)
content sha256:5f4463a1…  visual sha256:ab5ed1a9…  files sha256:2a020d23…
dyn/2 rev=2  dyn_hash sha256:0aae90f6…
```

其他：`smb1_1_1` v5（191×15，S1→G1 35.4t / 21 jumps，content `sha256:6cabf67f…`）；`rpg_demo_01` v7（100×100，6 regions / 1 choke / 3 routes）。

## 4. 目录结构（精简）

```text
src/
  core/hash/        规范化 JSON、SHA-256、hash profile
  map/              store、schema、derive、merge、world、dyn-*、var-*、log-*、token-observer（token 记录）
  view/             ViewProfile、四视图投影、RenderFrame、SVG、HTML viewer
  nav/              astar/dijkstra、平台图、route、JPS/HPA*/Theta*/D* Lite/flow/CBS/ORCA
  query/            MapIndex、实体解析
  card/             Map Card V2（VIEW 元数据 + 投影覆盖）
  image/            stitch、grid、calibrate、characters、build、render、errors
  host/             设置页后端：admin（只读）、admin-actions（写）、admin-descriptors（Remote 描述符）、admin-remote（Gateway 接收者）、admin-service
  config.ts         插件配置校验 + 轻量/高级模式
  client/           浏览器半侧：设置页、wiring（槽位 + 命名空间接线）、locales、DOM helpers、DSH 环境类型
  tool/             map / nav 定义、helpers、token-accounting（只记录）
  security/         SafeFs、PathPolicy、approval、audit、limits
  cli/mapforge.ts   全部 CLI 子命令
  plugin.ts         DSH 插件入口（apply / approval / systemPrompt / 设置页挂载）
plugin/             icon.svg、locale
config/             安全与插件配置说明
maps/               地图库（12 张 + mapset.json）
tests/              426 条测试
tools/              verify-map、verify-mapset、hash-acceptance、showcase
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
- 设置页是 DOM-only：React 只作为宿主提供的组件外壳（`useRef` + `useEffect` 挂载 DOM 树），页面本身不建 React 组件树。
- loader 行必须是裸包名 `dsh-map`：DSH 只对裸包名扫描 `dsh.client`，写成 `dsh-map/plugin` 会让浏览器半侧静默不加载。
- 回滚不假装：BASE 不可原地修改且目前无版本快照，目标哈希不等于当前版本时返回 `restored:false` 并给出原因，UI 用「冻结当前版本」。

## 7. 已知限制

- LOG 按段保留，已支持 `log retention`（先按天归档，再按字节上限删除）、`log privacy`、`log days`、`log archive`、`log summaries`；摘要压缩已落地为「日归档 + 每日摘要」，30 天/5GB 保留策略可在 `log retention` 中配置。
- DYN 自动提升规则未实现；当前只有显式 `dyn candidates/promote/demote`。
- M6 核心视角层、Map Card V2 与单文件 HTML viewer 已完成，六种视图（含 `grid_fp` / `point_click`）齐备；默认 `preview` 仍是原 visual 合成，只有显式 `--view` 走 frame 渲染。
- 车道（`lane2d`）目前只有数据字段和 profile，没有车道图寻路；沙盒（`sandbox`）按 `grid2d` 处理，没有液体/伤害层。
- 导航已实现 A* / Dijkstra / JPS / Theta* / D* Lite / Flow Field / HPA*（缓存抽象图 + 门户链）/ 平台图 / 经验图 / CBS 多单位 / ORCA 局部避让 / 跨图传送路线 / 车道图；1024×1024 HPA p95 门禁由 `npm run bench:nav` 覆盖。CBS 超过 8 单位或扩展上限会自动降级为优先级规划。
- route cache 是进程内 LRU，不跨进程持久化；HPA 在窄走廊/复杂地形上会自动回退整图 A*。
- 跨地图门/传送未实现。
- SQLite 后端支持同机多进程 `BEGIN IMMEDIATE` 写事务；仍禁止把数据库文件放网络共享或做多机共享。JSON 后端保持单写者。
- DYN 归档目前是快照表 `dyn_archive`，不包含 sprite 资产副本；跨机/跨会话归档留待后续。
- 历史回放不能还原当时的 VAR 激活快照。

## 8. 变更记录

### 2026-11-14（修复）

- **设置页导航条目不出现**（真实 Bug，不是设计）：原实现把 `settings.section` 的注册包在 `ctx.inject(['remote.mapAdmin'], …)` 里，且漏掉了 `ctx.slots.inject`。DSH 的 `SlotCore.register` 在槽位未声明时抛 `slot "settings.section" is not declared`，异常发生在 `apply` 内，导致整个导航条目静默消失；`$mount` 只是让它更难复现。
- 修复：`src/client/wiring.ts` 用 `ctx.slots.inject(SECTION_SLOT, …)` 等声明后再注册，**分区注册与 Remote 挂载解耦**；Remote 失败只让页面显示「地图服务未连接 + 原因 + 重新检测」，条目仍在。
- 页面改为懒取 Remote，具备 connecting / failed / ready 三态，不再可能停在「加载中…」。
- 补齐 copy 与外观：`src/client/locales.ts`（`zh`/`en`，页面文案 + 导航标签），`settings.section.icon` 复用 `plugin/icon.svg`，导航位置 `order: 20`。
- 新增 `tests/client-page.test.ts`：用带声明校验的 stub context 跑真实接线路径，断言「槽位未声明时不注册」「Remote 失败条目仍在」「三态可见」；`tests/client-bundle.test.ts` 改为断言 bundle 里确实存在 `slots.inject`，而非只做字符串黑名单。
- **设置页内容空白**（第二个真实 Bug）：槽位图标返回的是 DOM 节点，而 DSH 用 React reconcile，返回非元素会在 reconcile 时抛错并被错误边界吞掉。图标改用 `createElement('svg', …)` 构造。
- 命名空间等待改为正规做法：`ctx.inject(['remote.mapAdmin'], …)` → `page.attachRemote(remote)`，并在命名空间撤回时退回 connecting；删除手工的 `notifyRemoteReady`。
- 新增**真实渲染测试** `tests/client-render.test.ts`（devDependency `react@18.3.1` + `jsdom` + 官方类型包）：真实挂载组件，断言图标产出 `<svg>`、页面内容可见、重复挂载不重复渲染。做过变异验证——把图标改回返回 DOM 节点后该测试立即失败，还原后 4/4 通过。
- A 项收尾：`src/config.ts` 提供配置校验（未知字段/非法值抛 `ConfigError` 并指出字段，不静默降级）与轻量/高级模式（`MODE_TABS`，默认 `lite`，设置页可即时切换）；`src/map/token-observer.ts` + `src/tool/token-accounting.ts` 把每次 `map`/`nav` 答案的估算 token 与耗时追加到 `maps/<id>/log/tokens.jsonl`，概览页显示汇总，**只记录不设门禁**（设计文档要求）。
- 删除 `src/client/react.d.ts`：改用真实 `@types/react`，避免手写声明与官方 `ReactElement` 冲突。
- B-10 加载性能测量从三次取最优改为五次取最优：全量并发下三次可能全部落在 I/O 抖动窗口，导致 405 套件偶发 265ms 误报。
- 426 tests。

### 2026-11-14

- G7 设置页：Host `mapAdmin` Typert Remote，走显式 strict 注册——描述符集中在 `src/host/admin-descriptors.ts`，Host `ctx.typert.register` 与浏览器 `ctx.remote.$mount` 共用同一份。11 个端点：`overview/maps/detail/card/preview/planImport/commitImport/rollbackTargets/rollback/freeze/selfcheck`。
- `src/host/admin-remote.ts` 的 `MapAdminService` 在实例上写 `typertRemote` 绑定（`service === instance`、`serviceKey`、`namespace`），不引入 `TypertRemoteService`，因此本包对 Typert 零运行时依赖。
- 浏览器半侧 `src/client/`：DOM-only 设置页（无 React 组件树），注册 `settings.section`（id `dsh-map`），五个标签页；方法返回 `RemoteResult<T>`，在一处解包。
- 导入两段式：`planImport` 只解析并登记 15 分钟单次票据，`commitImport` 重新解析后写入；路径相对已批准输入 root。
- 回滚诚实降级：无版本快照时不假装恢复，返回 `restored:false` 与原因；UI 用「冻结当前版本」。
- 打包：`build.mjs` 用现有 esbuild 产出 `lib/client.js` 的 `window.__ModuleLoader__.load` IIFE（约 26 KB），未引入 tsdown；`package.json` 增加 `exports["./client"]` 与 `dsh.client`；loader 行必须是裸包名 `dsh-map`，否则浏览器半侧不加载。
- 模型下载整块不渲染（留 G8/VLM）；四点标定留到下一轮。
- 新增 `tests/host-admin.test.ts`、`tests/host-remote-contract.test.ts`、`tests/client-bundle.test.ts`；398 tests。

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

1. G8：模型下载与 VLM（本轮明确不做；设置页现在不渲染该模块）。
2. 画布四点标定（导入向导的交互部分，本轮延后）。
3. 版本快照存储，让回滚能真正恢复到旧版本（当前 BASE 不可原地修改且无快照）。
4. 真实 DSH Web 全流程手工联调收尾。
5. DYN 自动提升规则与归档。
