# dsh-map

[![npm](https://img.shields.io/npm/v/mapforge.svg)](https://www.npmjs.com/package/mapforge)
[![node](https://img.shields.io/node/v/mapforge.svg)](https://www.npmjs.com/package/mapforge)
[![ci](https://github.com/123cxk312/dsh-map/actions/workflows/ci.yml/badge.svg)](https://github.com/123cxk312/dsh-map/actions/workflows/ci.yml)

面向 AI 的 2D 地图数据层与 DSH 插件。核心能力：

- BASE 基准地图：导入、校验、版本、冻结、分块存储。
- VAR 状态变体：按 quest/save 条件激活的只读地图覆盖补丁。
- DYN 动态层：`dyn/2` 运行时事实、TTL/置信度、乐观并发与 `WorldSnapshot`。
- LOG 事件日志：`log/events.jsonl` append-only、seq 连续性、B-26 校验。
- AI 查询：`MapIndex`、Map Card、near/nearest/search/where。
- 导航：grid4/grid8 A*、Dijkstra、JPS（允许切角时自动启用）、Theta*（any-angle，`theta:true`）、D* Lite（动态重规划）、Flow Field（`nav({op:"field"})`）、HPA*（缓存抽象图 + 门户链，1024² p95 ≤20ms）、CBS/ORCA 多单位、跨图传送路线、车道图、平台图 A*、经验图（learn/route）、jump/drop 路线、版本化 route cache。
- 视觉建图：截图/视频/中间图 → 结构化 BASE + visual 数据 + 唯一地图图片。
- DSH Web 插件：`map` / `nav` 两个模型工具（截图建图走 `map({op:"build"})`）。
- 交付物：`validation.json`、`preview.png`、`preview.svg`、地图级 `README.md`。

项目总览与变更记录：`PROJECT_OVERVIEW.md`。
设计依据：`dsh-map-2d-design-v1.md`。

> 只想安装和使用插件？直接看 [DSH Web 插件](#dsh-web-插件)。<br>
> 需要建图、校验或维护地图库，继续看后面的 BASE / CLI / 视觉建图章节。

## 快速开始

### 使用者：装插件

```powershell
dsh plugin --profile web add mapforge
dsh web --no-open
```

> **刚发布的新版本可能延迟拿到**：pnpm 默认 `minimumReleaseAge=1440`（24 小时），
> 发布不足 24 小时的版本可能被回退到上一版。需要立即安装指定版本时显式写版本号，例如
> `dsh plugin --profile web add mapforge@0.3.5`；不着急可等 24 小时后重试。

装完即可用：npm 包自带一张已冻结的示例地图 `rpg_dungeon_2`（`status=completed`），
不设置 `DSH_MAP_ROOT` 时插件会回退到包内 `maps/`。设置页「地图」section 会出现，
`map` / `nav` 两个工具立即可用。

npm 包名是 `mapforge`，插件在 DSH 中的 id 仍是 `dsh-map`。设置页 section、
工具名、`dsh-map/*` 协议标识与地图根目录都不变，已有 profile 与地图无需迁移。

需要 Node.js **24.0+**。`npm test` 使用 `--test-global-setup`，该参数在 Node 24 才可用；Node 22 会在启动测试前报错。`zstd` 解码同样需要较新的 Node。

### 遇到问题？

先看 [README 的 DSH Web 插件章节](#dsh-web-插件) 与 [已知限制](https://github.com/123cxk312/dsh-map/blob/main/TESTING.md#已知限制)。
仍然卡住请开 GitHub Issue：<https://github.com/123cxk312/dsh-map/issues/new/choose>
（有 bug 模板与使用反馈模板；附上 mapforge 版本、安装方式、系统、完整输入与输出/错误码）。
**不要**在 Issue 里粘贴 token、OTP、凭据或私有地图全文；给最小复现或脱敏片段即可。

### 开发者：从源码

```powershell
npm install
npm test
npm run typecheck
npm run build
```

> **本地测试偶尔失败？** Windows + Defender 环境下，全量测试约 14% 的运行会有一个
> 用例失败，且每次失败的用例不同（多在 freeze / 文件写入路径），错误通常是
> `EPERM` / `EBUSY`。单文件重跑即可通过；CI 的两个平台一直是绿的。这是杀毒软件
> 在原子替换期间持有临时文件句柄导致的，不是代码回归。

## 从零克隆

```powershell
git clone https://github.com/123cxk312/dsh-map.git
cd dsh-map
npm install
npm run build
npm test
npm run typecheck
```

仓库只发布 `maps/rpg_dungeon_2` 一张图（19 个文件，约 700 KB）。`maps/mapset.json`、`showcase.html` 和 `lib/` 都是本地生成物，不随仓库发布；第一次 `finalize` / `freeze` 会重建 mapset。其余 `demo_*`、`sample_*`、`_interpret_*` 地图只存在于维护者的完整工作区。

`test-resources/` 不随仓库发布：里面的截图来自第三方游戏，版权不属于本项目，已从全部提交历史中移除。依赖这些截图的 59 个测试在没有 `%TEMP%\mapwork\seq` 时会 skip；这是预期行为，不是失败。

仓库用 `.gitattributes` 强制 LF。Windows 上即使 `core.autocrlf=true`，`code_hash` 和 `treeDigest` 也不受换行影响；不要用会写 CRLF 的编辑器改 `src/map/validation-report.ts`、`src/map/coord.ts`、`src/map/validate.ts` 或 `maps/**/*.json`。

CLI：

```powershell
node lib/mapforge.js list
node lib/mapforge.js validate rpg_dungeon_2
node lib/mapforge.js verify rpg_dungeon_2
node lib/mapforge.js preview rpg_dungeon_2
node lib/mapforge.js view rpg_dungeon_2 --view isometric --scale 8
node lib/mapforge.js view rpg_dungeon_2 --view isometric --json
node lib/mapforge.js viewer rpg_dungeon_2
```

插件安装、配置和 `map` / `nav` 工具用法见 [DSH Web 插件](#dsh-web-插件)。

验证记录（三轮独立测试、修复清单与未覆盖范围）见 [TESTING.md](TESTING.md)。

## 目录结构

```text
src/
  map/
    types.ts          BASE 类型与 schema 版本
    schema.ts         运行时 schema/枚举/ID/边界校验
    validate.ts       完整校验：连通性、坐标 round-trip、冻结哈希
    store.ts          BASE 读写、分块存储、版本、原子写、冻结
    bitboard.ts       walkable/solid 位图编解码
    rle.ts            terrain 游程编解码
    hash.ts           规范化 JSON + content/visual/files/freeze 哈希
    visual-hash.ts    visual.bin 语义投影哈希
    coord.ts          2D 坐标、仿射/单应、校准、round-trip
    profile.ts        视角/移动/交互组合规则
    grid.ts           栅格 BFS/可达性
    calibrate.ts      从 visual/vision 数据推导 calibration
    audit.ts          实体审计字段补齐与缺失统计
    derive.ts         自动 regions/chokes/routes/distances
    validation-report.ts B-01..B-26 验证报告
    preview.ts        SVG 调试图
    preview-image.ts  preview.png 叠加预览
    deliverables.ts   finalize（validation + preview + README + meta）
    visual-store.ts   写 visual 数据并更新 meta 哈希
    dyn-store.ts      dyn/state.json、dyn_hash、dyn verify
    dyn-facts.ts      dyn/2 facts、TTL/置信度、乐观冲突
    dyn-writer.ts     进程内按地图串行批量写入
    dyn-sweep.ts      TTL 落盘（last_known / 删除过期）
    dyn-gates.ts      四道纯函数闸
    dyn-promote.ts    DYN → VAR 提升 / last_known 降级
    world.ts          WorldSnapshot（BASE + VAR + DYN 只读视图）
    log.ts            dsh-map/log/1 事件 schema 与校验
    log-store.ts      append-only JSONL、seq/查询/verify
    log-replay.ts     纯内存 replay（只读时光机）
    log-metrics.ts    LOG 只读指标聚合
    var.ts            VAR schema、条件求值、var_set_hash
  view/               ViewProfile、四视图投影、RenderFrame、确定性 SVG、HTML viewer
  import/             CSV / JSON / TMX / LDtk 导入
  nav/                A*、路线、平台图
  query/              MapIndex、near/nearest/search/resolve
  card/               Map Card
  tool/               map/nav 工具
  vision/             SMB1 视频视觉建图
  image/              截图建图、tile 模型、角色、visual 格式、渲染、感知去重
  cli/                mapforge 命令行
  fixtures/           合成地图生成器
tests/                node:test 测试
tools/                零依赖验证脚本（verify-map.mjs / hash-acceptance.mjs）
samples/              示例与中间图
config/               地图校正与 regions 覆盖
maps/                 运行时地图库（生成，gitignore）
```

## BASE 数据格式

```text
maps/<map_id>/
├─ base.json
├─ chunks/<cx>_<cy>/
│  ├─ walkable.bin     64×64 可走位图，stride=8
│  ├─ solid.bin        64×64 横版实心位图，stride=8
│  ├─ terrain.rle      64×64 语义地形（void/floor/wall）
│  ├─ ladders.bin      64×64 梯子位图，stride=8（梯子格同时必须可走）
├─ visual.json / visual.bin / visual.png / map.characters.png
├─ preview.png
├─ preview.svg
├─ viewer.html        单文件多视图查看器（派生，不进 hash）
├─ validation.json
├─ README.md
└─ meta.json
```

存储规则：

- 所有二进制层只写 `chunks/`；不再使用根目录 `walkable.bin` / `solid.bin` / `terrain.rle`。
- 每个 chunk 固定 64×64；边缘不足部分补 0；`stride=8`。
- `chunk` 记录 `size=[64,64]` 与 `count=[cx,cy]`。
- `game` 必须是稳定小写 ID（`^[a-z0-9][a-z0-9_.-]*$`），展示名在 `ext.game.name`。
- 实体、区域、choke、route 可带：
  ```json
  "audit": { "source": "vision", "confidence": 0.85, "version": 1, "evidence": "..." }
  ```
- `derived` 保存 `chokes`、`routes`、`distances`、`region_adjacency`。

### 坐标与校准

- 栅格地图：整数 tile 坐标，`[x, y]`。
- 横版地图：`coord.type=world2d`，`unit=tile`，`solid` 为 1 表示实心。
- `coord.calibration` 必填：`affine2d`（6 个数）或 `homography3x3`（9 个数）矩阵 + `rmse`。
- `coord.screen` 是校准后的像素域：截图地图为拼接 canvas，视频地图为裁剪帧。
- 矩阵约定：tile 左上角 → 像素左上角；`screen_x = tx + x * tile_w`，`screen_y = ty + y * tile_h`。
- 视觉地图必须是计量型校准；无截图来源的导入/合成地图用显式 `{"type":"none","matrix":[],"rmse":0}`。
- `rpg_dungeon_2`：`screen=[1660,1725]`，`affine2d [64,0,446,0,64,255]`，rmse 0。

### coverage 口径

- `coverage.canvas`：拼接画布中有效源像素占比。
- `coverage.content`：地图 bbox 内非空 tile 占比。
- `coverage.walkable`：walkable tile / 非空 tile。

### 哈希与冻结

- `hash`（content hash，profile `dsh-map/hash/2`）：`sha256(规范化 base + 解码后的 walkable/solid/terrain/ladders)`。
- 参与 content hash 前，必须从 `base.json` **物理删除** 以下键（不是设为 `null`）：
  - 顶层：`hash`、`meta`、`version`、`name`、`ext`、`dependencies`、`assets`
  - `meta` 内 5 个易变键：`status`、`verified_at`、`completed_at`、`completed_by`、`freeze_hash`
  - 额外排除 3 个质量/溯源键：`confidence`、`source`、`author`
- `geometry_hash`（`dsh-map/geometry/1`）：在 content hash 基础上再删除 `id`、`game`，用于跨地图/跨游戏去重；物理层、坐标、profile、实体一致即视为同一 geometry。
- `meta` 整体不参与 content hash；`confidence/source/author` 不产生内容噪声。
- Canonical JSON：递归按键名 UTF-16 code unit 升序；无空白；数组保持顺序；对象 `undefined` 键删除；数字用 ECMAScript `JSON.stringify` 语义（拒绝 NaN/Infinity）；输出 UTF-8。
- 层顺序固定 `walkable`、`solid`、`terrain`、`ladders`；每层 `width*height`、行优先；walkable/solid/ladders 为 `0/1`，terrain 为 `0=void/1=floor/2=wall`。梯子格必须同时是 walkable（store 读写两侧与 `validateBase` 都校验），因此网格 A*/JPS/HPA 无需特殊处理即可走梯子。v2 追加 `name\0byteLength\0` 帧；hash 使用解码后的每格 1 字节，不依赖 bitboard 的 LSB-first 位序、字节序或 chunk padding。
- `visual_hash`（profile `dsh-map/visual-hash/2`）：对 `visual.json`（`dsh-map/visual/3`）+ `visual.bin` 做语义投影（tileSize/origin/grid/screen/calibration、每格纹理 hash、按 id 排序的**静态 NPC** 及 sprite hash）；排除 timings/warnings/atlas 索引/PNG 字节。`visual.bin` 的 terrain 与 NPC 记录因此被冻结覆盖。
- **静态/动态边界**：`base` 与 `visual` 中禁止出现 player。主角只存在于 `dyn/state.json` 和 `dyn/player.png`；`base.entities.spawns` 只保留出生点。发现 `base.entities.pois[].kind="player"` 返回 `ERR_PLAYER_IN_BASE`；`visual.json` / `visual.bin` 中出现 player 返回 `ERR_PLAYER_IN_VISUAL`。
- 权责（方案 A 分层实现）：`visual.bin` 的 terrain/角色语义进入 `visual_hash` 并参与 `freeze_hash`；`visual.png` / `map.characters.png` 仍是派生物，由 `meta.files` 校验字节一致性。`dyn/**`、`var/**`、`log/**` 不进入 `meta.files` / `files_hash`。
- `freeze_hash`：`visual_hash == null ? content_hash : sha256("dsh-map/freeze/2\n" + content_hash + "\n" + visual_hash)`。
- `meta.files` 记录所有交付文件的 SHA-256；`visual.*` 也在其中。`mapforge verify <id> --files` 或 `node tools/verify-map.mjs maps/<id>` 可逐文件校验。
- Phase 4 验收：`npm run build` 后运行 `node tools/hash-acceptance.mjs maps/<id>`，断言“删除 5 键 vs 设为 null”同 hash、confidence/source/author/version/name/ext 不变 hash、内容变更必变 hash，并跑 `verify`。
- 完整可复制规范同时写入每张地图的 `README.md` 和 `validation.json` 的 `hash_spec` 字段。
- `draft`：可反复保存；版本号只在 content hash 或可观察文件集变化时递增（内容完全相同的一次保存不升版）；content hash 不随版本/名称/元数据变化。
- `completed`：写入 `freeze_hash`；之后 `save` 返回 `BASE_FROZEN`；内容或视觉语义被篡改时加载返回 `FREEZE_HASH_MISMATCH`；逐文件篡改由 `verify` 报告 `FILES_HASH_MISMATCH` / `FILE_MISSING`。
- `completed` 不可通过手改 `base.json` 降级回 `draft`。旧 profile `dsh-map/hash/1` 仍可读取；`mapforge rehash <id>|--all` 升级到 v2。
- **冻结前置**：`freeze` 会先读 `validation.json`——缺失报 `VALIDATION_MISSING`、`map_id`/content hash/`code_hash` 不符报 `VALIDATION_STALE`、`summary.fail > 0` 报 `VALIDATION_FAILED`，错误都带 `Next:` 提示。`code_hash` 是 `validation-report.ts`/`coord.ts`/`validate.ts` 的哈希，构建期由 `build.mjs` 注入；校验器改过之后旧报告即失效。`unmeasured` 不阻断（多数地图都有未采集证据的检查）。
- `verify` 的 `validation` 字段独立于 `issues`：文件完好但报告过期的地图仍是 `ok`，另打 `VALIDATION STALE`；`--strict-validation` 才让它失败。`verify --all` 只校验哈希与文件完整性，不评判地图质量（质量看 `mapforge validate`）。

### 校验（B-01..B-26）

`validation.json` 的每条检查有四种状态，不是三种：

- `pass` — 跑了且满足。
- `fail` — 跑了且不满足。
- `skip` — 这张图没有该特性（横版图没有 choke、非 lane 图没有车道图），不做任何声明。
- `unmeasured` — 检查适用，但本报告无法判定：证据缺失，或代码只验证了一个前置条件。

`unmeasured` 是针对「本可以 pass 但其实什么都没测」的修正。当前属此类的有：`B-02`（project/unproject 是代数恒等，只证明矩阵可逆）、`B-06`（用自己派生的 chokes 自证）、`B-11`（层字节不是峰值内存）、`B-17`（lane 图未实现校验）、`B-18`（六视图互不比对）。四态之和等于检查总数，`summary` 同时给出四个计数。

### 多地图 / MapSet

- 单图继续使用 `dsh-map/hash/2`，不因 MapSet 重算。
- `dependencies` / `assets` 是顶层可选字段，不进入 `base_hash`；由 `deps_hash` 负责。
- `effective_hash = sha256("dsh-map/effective/1\\n" + base + "\\n" + (visual ?? "-") + "\\n" + (deps ?? "-"))`；无 visual/deps 时等于 `base_hash`。
- `set_hash` 覆盖排序后的 `{map_id,effective_hash}` + `{edge_id,seam_hash}` + `{asset_id,asset_hash}`；不包含 `files_hash`、version、name、时间戳。
- `manifest_hash` 覆盖完整 `mapset.json`，用于文件完整性。
- 边界只校验物理层 `walkable/solid/terrain`；梯子（`ladders`）不进入 seam hash —— 边界可通行性由 walkable 决定，梯子是边界内部的路线语义；视觉纹理变化交给 `visual_hash`。
- `kind='map' && mode='effective'` 的依赖环直接抛 `ERR_CYCLIC_DEPENDENCY`；`base`/`visual` 弱依赖允许成环。
- 单 set：`maps/mapset.json`；多 set：`maps/<set_id>/mapset.json`。`mapset.json` 是本地产物，不进入 `meta.files` / `package.json files`。

### 动态层 / dyn

```text
maps/<map_id>/dyn/dyn.sqlite    # 默认后端：SQLite WAL，schema dsh-map/dyn/2
maps/<map_id>/dyn/backend.json  # {"backend":"sqlite"}；迁移后由它决定读写后端
maps/<map_id>/dyn/state.json    # JSON 兼容/导出格式；兼容读 dsh-map/dyn/1
maps/<map_id>/dyn/player.png    # 主角精灵（可选）
```

- 默认后端是**本地 SQLite**：`dyn_meta` / `dyn_actor` / `dyn_idempotency` / `dyn_conflicts` / `dyn_archive`，WAL + `BEGIN IMMEDIATE` + `busy_timeout=5000`。
- 读取不会留下侧车文件：WAL 模式下 `readOnly` 与 `PRAGMA query_only` 仍会创建 `-wal`/`-shm`，所以只读路径用 `immutable=1` 打开；若 SQLite 拒绝（例如另有写连接持有数据库），回退为普通只读打开，宁可留下侧车也要把数据读出来。
- `state.json` 保留为导入/导出和旧数据兼容格式；`mapforge dyn migrate <id> --to sqlite` 从 JSON 迁移，`mapforge dyn export <id> --to json` 切回 JSON，`dyn_hash` 必须保持不变。
- SQLite 只用于本机存储，不是网络服务；不引入 `dyn serve`、token、TLS 或多机共享。
- `dyn/2` actor 是运行时事实：`kind` 支持 `player|npc|enemy|ally|obstacle|resource|item|event|hazard`；`state` 支持 `current|last_known|inferred|conflict|dead`；可带 `conf/ttl/observed_at/last_seen/updated_at/zone/source/version/blocking/payload`。
- `dyn/1` 仍可读取和校验；新写入使用 `dyn/2`。需要升级旧文件时运行 `mapforge dyn upgrade <id>`。
- TTL 是只读投影：`ttl` 内为 `current`，`ttl..2×ttl` 转 `last_known` 且置信度衰减，超过 `2×ttl` 视为过期；读取不修改文件，`mapforge dyn expire <id> --at T` 或 `dyn sweep` 才落盘。
- `dyn sweep` 把 TTL 投影落盘（`current → last_known`、删除过期 actor），并写 `dyn_write` / `dyn_expire` LOG；置信度衰减本身仍由读取时投影，不重复写入。
- `DynWriter` 在进程内按地图串行批量写入；跨进程仍遵循同一 `map_id` 单写者规则。
- `dyn-gates` 提供四道纯函数闸（传感器/语义/持久性/决策相关性），供后续 Vision Adapter 或运行时写入使用。
- `dyn candidates` 用当前 actor 的 `version` 作为观测次数代理，输出四道闸的 keep/drop 判断。
- `dyn promote` 把稳定的 DYN 实体提升为新的 VAR 文件：必须显式给 `--var` 和 `--when`，先检查 BASE/region/derived 保留 ID，不自动改 BASE；支持 `resource/hazard/npc/item/event` 等实体 kind。
- `dyn demote` 把 actor 状态改为 `last_known`，用于人工降级；真正的过期删除仍由 `dyn sweep` 完成。
- 写入使用乐观并在冲突时快速失败：`expected_rev` + actor `version`；冲突抛 `ERR_DYN_CONFLICT`，绝不静默覆盖；SQLite 后端同时写 `dyn_conflicts` 表和 `conflict` LOG 事件，可用 `mapforge dyn conflicts <id>` 查看。
- 对局结束可 `mapforge dyn archive <id>` 把当前 DYN 快照写入 `dyn_archive`；加 `--clear` 会在快照后清空活动 actor/meta。
- `WorldSnapshot` = BASE（可叠加 VAR）+ DYN 的只读视图。`map` / `card` / `near` / `search` 会看到 DYN actor；`nav` 省略 `from` 时默认从主角当前坐标出发，没有主角时回退到出生点。
- `map` / `nav` 可传 `context: {quests, save, flags}` 激活 VAR；不传时只读 BASE+DYN。`mapforge preview` 支持 `--context` / `--context-file`。
- `dyn_hash` 绑定当前 `base_hash`、actor 状态和 sprite 字节；主角移动只改变 `dyn_hash`，不改变 `base_hash` / `visual_hash` / `files_hash` / `set_hash`。
- `runtime_hash = f(effective_hash, dyn_hash)`，仅用于运行时缓存 key。
- `dyn/**` 不写入 `meta.files`，不进入 `files_hash`，不进入 MapSet manifest，不打包。
- 迁移：`mapforge dyn migrate <id>`；校验：`mapforge dyn verify <id>` 或 `mapforge verify <id> --dyn`。B-23 检查 base/visual 无 player、dyn 绑定当前 base；B-25 检查 DYN facts；B-26 检查 LOG。

### 状态变体 / VAR

```text
maps/<map_id>/var/q12_done.json   # schema dsh-map/var/1
maps/<map_id>/var/night.json
```

- VAR 是 BASE 上的条件覆盖补丁，不是第二张地图；第一版支持 `scope: "quest" | "save"`。
- `when` 支持 `all/any/not` + `quest/state`、`save`、`flag`；条件是 JSON，不写自然语言。
- 差异只写 `chunks`（64×64 局部 tile diff）、`entities`、`portals`、`regions`，不复制整图。
- `entities.op` 为 `add|remove|update`；`update` 整条替换实体。`portals.op` 为 `enable|disable|add|remove|update`；`regions.op` 为 `add|remove|update`。
- 多个 VAR 同时激活按 `priority` 排序；同一 tile/entity/portal/region 冲突抛 `ERR_VAR_CONFLICT`。
- `var_set_hash` 由激活 VAR 的规范化 JSON 计算，遵循稳定 key 排序；不进入 `set_hash` / `manifest_hash` / `files_hash`。
- `BASE + VAR` 合并为只读快照，`snapshot_hash = f(base_hash, var_set_hash)`；不写回 BASE。
- `var/**` 不写入 `meta.files`，不进入 `files_hash`，不进入 MapSet manifest，不打包。
- 命令：
  - `mapforge var list <map_id>`
  - `mapforge var show <map_id> <var_id>`
  - `mapforge var write <map_id> <var_id> --file PATH`
  - `mapforge var validate <map_id> [--var ID] [--context JSON]`
  - `mapforge var hash <map_id> [--context JSON]`
  - `mapforge var preview <map_id> <var_id> [--context JSON]`
- 校验项：`B-24 VAR overlay`。

### 事件日志 / LOG

```text
maps/<map_id>/log/events.jsonl
```

- append-only JSONL，一行一个事件；写入后不修改、不删除。
- 必填：`seq`、`t`、`type`、`map_id`、`source`、`v`。
- 可选：`session`、`actor`、`payload`。
- 事件类型包括 `map_load/map_unload/var_activate/var_deactivate/dyn_write/dyn_expire/entity_spawn/entity_move/entity_despawn/poi_discover/route_request/route_result/action_result/ai_test/ai_label/profile_change/settings_change/conflict/error/degrade`。
- `seq` 从 1 开始且连续；`log verify` 检查 JSON、schema、payload 必填字段和 seq 连续性。
- DYN 的 `set/move/remove/apply/expire` CLI 会自动写 `dyn_write` / `dyn_expire` / `entity_despawn` 事件。
- DYN 冲突（`ERR_DYN_CONFLICT`）会追加 `conflict` 事件，记录 `entity_id`、`field` 和错误信息。
- LOG 写入失败不会回滚已完成的 DYN 写入，但 CLI 会输出 `E LOG` 并以非零退出码提示审计失败。
- `map` / `nav` 工具目前只读，不写 LOG；LOG 不注入模型上下文。
- `log/**` 不进入 `meta.files`、`files_hash`、MapSet manifest 或 package。
- 命令：
  - `mapforge log append <map_id> --type TYPE [--payload JSON|--payload-file PATH]`
  - `mapforge log list <map_id> [--type TYPE] [--since T] [--until T] [--limit N]`
  - `mapforge log tail <map_id> [--limit N]`
  - `mapforge log replay <map_id> [--at T] [--context JSON|--context-file PATH] [--from REF --to REF]`
  - `mapforge log metrics <map_id>`
  - `mapforge log rotate <map_id>`：把 `events.jsonl` 移入 `log/parts/part-NNNNNN.jsonl` 并清空活动文件
  - `mapforge log compress <map_id> [--keep N]`：把较旧分段压缩为 `.jsonl.zst`（无 zstd 时回退 `.gz`），保留最近 N 段原文
  - `mapforge log retention <id> [--keep-days 30] [--max-mb 5120] [--min-segments 1]`
  - `mapforge log repair <id> [--apply] [--json]`：修复重复 seq（默认 dry-run）
  - `mapforge log segments <map_id>`：列出活动文件与分段的大小/编码
  - `mapforge log verify <map_id>`
- `log replay` 是纯只读时光机：只在内存中按 seq 应用 `dyn_write` / `entity_move` / `entity_despawn` / `dyn_expire` / `var_activate` / `var_deactivate`，输出某时刻的 actors/facts，不写回 BASE、VAR 或 DYN。
- `log replay --context` 会把当前激活的 VAR 集合并入只读快照；`--from/--to` 可直接在回放快照上计算路线（不写任何文件）。
- `log metrics` 输出事件总数、类型分布、DYN 写入/过期、冲突和错误计数。
- 校验项：`B-26 LOG integrity`。
- 轮转后 `seq` 跨分段连续；`list/tail/replay/metrics/verify` 自动读取全部分段。压缩写盘后会解压逐字节比对，通过才删除原文件；`verify` 同时报告分段数与压缩段数。
- 保留策略：`mapforge log retention <id> [--keep-days 30] [--max-mb 5120] [--min-segments 1]` 先归档过期整天，再按总字节上限从最旧分段删起；活动 `events.jsonl` 与 `log/days/` 归档永不删除。**归档失败会中止并删除零个文件**。`log days` 按 UTC 日期汇总事件数；`log privacy` 扫描截图路径、密钥字段和长段自由文本，命中时退出码为 1。
- 崩溃自愈：rotate 在「分段已写、活动文件未清空」的窗口被中断时，下次 rotate 会先补做清空而非重复写入（否则 seq 重复会让此后所有 rotate 永久失败）；compress 遇到已存在的目标先解码比对，一致则只补删除、不一致则拒绝覆盖；同一天重复归档会按 seq 合并而不是覆盖。
- `mapforge log repair <id> [--apply]` 是唯一会重写日志的命令，且**只删重复**（保留首次出现），不改写、不臆造事件。默认 dry-run；`gap` 只报告不补；同一 seq 携带不同 payload 时停止并报错，交人判断。修复结果先写成一个新分段并校验通过，才删除旧分段。
- 按天归档：`mapforge log archive <id> [--keep-days N] [--keep-parts N]` 把已封口分段合并为 `log/days/YYYY-MM-DD.jsonl` 并写 `log/summaries/YYYY-MM-DD.json`（事件计数、分类型计数、路线成功率所需计数、`events_hash`）。只有日文件和摘要写盘校验通过后才删除原始分段；最新 1 个 part 保留为写入缓冲。`log summaries` 输出每日摘要与汇总指标，`log verify` 会报告归档天数。

### 多视角渲染 / VIEW

- 地图真值只有一份 canonical 坐标；`src/view/` 只做屏幕投影，不修改 BASE/VAR/DYN，也不写 LOG。
- 支持 `top_down` / `isometric` / `hex` / `side_view` / `grid_fp` / `point_click` 六种视图；默认由 `coord.type` 与 `profile.view` 推断。
- `ViewProfile` 固定 `scale`、`tile`、`origin`、`padding`、`background`、`ySort`；`RenderFrame` 是确定性的 JSON 图元列表，可被 SVG/PNG 或 HTML viewer 直接消费。
- 等距使用 2:1 菱形，六边形使用 flat-top odd-q 网格，侧视绘制 `solid` 实心块；路线、区域、DYN 标记叠加在同一 frame 中。
- `grid_fp` 是网格第一人称俯视示意：实心格显示为墙，开放格显示为地面，hotspot 仍按 canonical 坐标标记；`point_click` 把 region 画成房间、`region_adjacency` 画成虚线边、hotspot `shape` 画成可点击框。
- 交互查询走 `nav({op:"interact"})`：`mode=mouse|graph` 按点击/目标解析 hotspot，`mode=raycast` 从 `at` 沿 `facing` 逐格命中 hotspot 或墙。
- Map Card V2 在 header 后增加一行 `VIEW <id> projection=... tile=... y-sort=...`；`map({op:"card"})` 支持 `view` 覆盖。
- 命令：
  - `mapforge view <id> [--view ID] [--scale N] [--padding N] [--from REF --to REF] [--at T] [--svg|--json]`
  - `mapforge viewer <id> [--view ID]`：写单文件 `viewer.html`，内嵌六个视图、平移/缩放、图层开关
  - `mapforge preview <id> --view ID`：用同一 frame 渲染 `preview.png` / `preview.svg`（不合成原 visual 图）
- `view` 纯只读：`--svg` / `--json` 只写 stdout；`viewer` 只写派生 `viewer.html`；`preview --view` 只写 `preview.*`。这些文件都不进 `files_hash`。

### meta.json

包含：

- `schema`、`map_id`、`version`、`status`、`hash`、`hash_profile`、`hashes`（content/visual/files/freeze）、`freeze_hash`
- `source`、`game`
- `created_at`、`updated_at`
- `tool: {name, version}`
- `validation: {pass, fail, skip, unmeasured}`
- `visual`（视觉地图）
- `files`：base、chunks、visual、preview、validation、README 等哈希

## CLI

```powershell
# 合成地图
mapforge init <id> --preset empty|maze|rooms|choke --width N --height N --seed N
                  --name S [--game ID] [--freeze] [--out maps]

# 导入
mapforge import <file> --id <id> --name S [--game ID]
                       --format csv|json|tmx|ldtk
                       --walkable-mode solid|open
                       --level <ldtk-level-id> [--freeze] [--out maps]

# 视觉建图（SMB1 1-1 默认参数）
mapforge vision <video> --id <id> --name S [--game ID]
                    --crop 1200x970+360+38 --tile 75x70 --origin 38,7
                    --fps 10 --hud-rows 2 --height 15
                    --min-confidence 0.55 --max-shift 6
                    --jump-height 4 --jump-distance 5
                    [--overrides config/smb1_1_1.overrides.json]
                    [--ffmpeg PATH] [--freeze] [--no-preview] [--out maps]

# 截图建图
mapforge build-image --id <id> [--input DIR] [--pattern GLOB] [--stitched FILE]
                     [--name S] [--game ID] [--game-name S] [--tile auto|N]
                     [--characters "C1:player:7,6;C2:npc:screen:510,447"]
                     [--no-characters] [--no-crop] [--dedup 0|50-100]
                     [--source-scale N] [--max-shift N] [--out maps]

# 校准 / 迁移 / 派生 / 交付 / 校验
mapforge calibrate <id> [--all] [--dry-run] [--out maps]
mapforge migrate-layout <id> [--all] [--game ID] [--game-name S] [--out maps]
mapforge derive <id> [--all] [--out maps]
mapforge finalize <id> [--all] [--out maps]
mapforge verify <id>|--all [--expect HASH] [--field content|visual|files|freeze] [--json] [--out maps]
mapforge verify <id> --dyn [--json] [--out maps]
mapforge dyn migrate <id> [--to sqlite] [--json] [--out maps]
mapforge dyn export <id> --to json [--json] [--out maps]
mapforge dyn archive <id> [--clear] [--reason S] [--json] [--out maps]
mapforge dyn conflicts <id> [--limit N] [--json] [--out maps]
mapforge nav learn <id> --file PATH [--time N] [--risk N] [--ok|--fail] [--source S] [--out maps]
mapforge nav experience <id> [--prune] [--json] [--out maps]
npm run bench:nav                     # 1024×1024 HPA p95 门禁（bench:nav）
mapforge dyn verify <id> [--json] [--out maps]
mapforge dyn show <id> [--at T] [--json] [--out maps]
mapforge dyn list <id> [--at T] [--json] [--out maps]
mapforge dyn set <id> <actor> --file PATH [--add] [--expected-rev N] [--out maps]
mapforge dyn move <id> <actor> <x,y> [--expected-rev N] [--out maps]
mapforge dyn remove <id> <actor> [--expected-rev N] [--out maps]
mapforge dyn apply <id> --file PATH [--expected-rev N] [--out maps]
mapforge dyn expire <id> [--at T] [--out maps]
mapforge dyn sweep <id> [--at T] [--json] [--out maps]
mapforge dyn candidates <id> [--at T] [--json] [--out maps]
mapforge dyn promote <id> <actor> --var ID --when JSON|--when-file PATH [--scope quest|save] [--group GROUP] [--priority N] [--name NAME] [--out maps]
mapforge dyn demote <id> <actor> [--expected-rev N] [--at T] [--json] [--out maps]
mapforge dyn upgrade <id> [--out maps]
mapforge log append <map_id> --type TYPE [--source S] [--actor A] [--session S] [--t T] [--payload JSON|--payload-file PATH] [--out maps]
mapforge log list <map_id> [--type TYPE] [--since T] [--until T] [--after-seq N] [--limit N] [--json] [--out maps]
mapforge log tail <map_id> [--limit N] [--json] [--out maps]
mapforge log replay <map_id> [--at T] [--context JSON|--context-file PATH] [--from REF --to REF] [--json] [--out maps]
mapforge log metrics <map_id> [--json] [--out maps]
mapforge log rotate <map_id> [--json] [--out maps]
mapforge log compress <map_id> [--keep N] [--json] [--out maps]
mapforge log segments <map_id> [--json] [--out maps]
mapforge log verify <map_id> [--json] [--out maps]
mapforge log privacy <map_id> [--json] [--out maps]
mapforge log retention <map_id> [--keep-days N] [--max-mb N] [--min-segments N] [--json] [--out maps]
mapforge log days <map_id> [--json] [--out maps]
mapforge log archive <map_id> [--keep-days N] [--keep-parts N] [--json] [--out maps]
mapforge log summaries <map_id> [--json] [--out maps]
mapforge var list <map_id> [--json] [--out maps]
mapforge var show <map_id> <var_id> [--out maps]
mapforge var write <map_id> <var_id> --file PATH [--out maps]
mapforge var validate <map_id> [--var ID] [--context JSON|--context-file PATH] [--json] [--out maps]
mapforge var hash <map_id> [--context JSON|--context-file PATH] [--json] [--out maps]
mapforge var preview <map_id> <var_id> [--context JSON|--context-file PATH] [--scale N] [--json] [--out maps]
mapforge rehash <id>|--all [--dry-run] [--out maps]
mapforge validate <id> [--out maps]
mapforge freeze <id> --by S [--out maps]
mapforge view <id> [--view top_down|isometric|hex|side_view|grid_fp|point_click] [--scale 8] [--padding 8] [--from REF --to REF] [--at T] [--svg|--json] [--out maps]
mapforge viewer <id> [--view top_down|isometric|hex|side_view|grid_fp|point_click] [--scale 8] [--padding 8] [--from REF --to REF] [--at T] [--out maps]
mapforge preview <id> [--view top_down|isometric|hex|side_view|grid_fp|point_click] [--scale 8] [--at T] [--context JSON|--context-file PATH] [--file PATH] [--out maps]
mapforge status <id> [--out maps]
mapforge list [--out maps]
```

所有命令都支持 `--allow-read DIR` / `--allow-write DIR`（可重复或逗号分隔）追加安全 root。

## 截图建图

当前 `rpg_dungeon_2` v12 的 canonical 入口是已拼好的中间图（原图不随仓库发布，请用自己的截图拼好后替换路径）：

```powershell
node lib/mapforge.js build-image --id rpg_dungeon_2 `
  --stitched path/to/stitched.png `
  --characters "C1:player:screen:510,447;C2:npc:screen:958,1215" `
  --source-scale 2 --dedup 95 `
  --game rpg_maker_vxace_dungeon --game-name "RPG Maker VX Ace Dungeon" `
  --out maps
```

流程：

1. 自动裁掉截图外圈黑边，按检测到的 tile 网格对齐内容 bbox。
2. `origin` 归一为 `[0,0]`，`coord.size` 只覆盖真实内容（rpg 为 14×18）。
3. `screen` 保留原始拼接画布尺寸，`calibration` 记录内容 bbox 在原始画布中的偏移。
4. 固定 64×64 网格切图，不做单 tile bbox/居中；边缘不足补 0。
5. `--dedup 95` 使用 pHash + 颜色直方图 + 平移容忍 SSIM 做感知去重，并做传递闭包聚类；`0` 关闭感知合并，50–100 为相似度百分比。
6. `--source-scale 2` 记录源截图是 2x 缩放；64 截图像素 = 32 原生像素 = 1 个逻辑 tile。
7. 自动生成 regions/chokes/routes，并写入 `chunks/`、`derived`。
8. `finalize` 生成 `preview.png`、`preview.svg`、`validation.json`、`README.md`。

角色种子支持两种坐标：

- `C1:player:7,6`：tile 坐标。
- `C2:npc:screen:510,447`：拼接图/屏幕像素，通过 `coord.calibration` 反投影为 tile。

输出规则：

- 地图和静态 NPC 同一份 BASE/visual 存储；主角只写入 `dyn/state.json` + `dyn/player.png`，不再生成 `characters.json` / `characters.png`。
- 只保留 `map.characters.png`，不再生成地形版 `map.png`。
- `map.characters.png` 只从 `base.json + visual.json + visual.bin + visual.png` 渲染，只包含地形与静态 NPC，不包含主角。
- 外圈黑边裁掉；地图内部黑底（void）保留。
- `coord.size` / `visual.grid` 只表示内容 bbox。
- `visual.json` 记录 `tileSize`、`origin`、`grid`、`screen`、`calibration`、`sourceBounds`、`contentBounds`、`coverage`、`rawTextures`、`uniqueTextures`、`mergedTextures`、`dedupAuditPairs`、静态 NPC 和 timings。
- `visual.json.characters[].source` 区分 `detected` 与 `seed`，记录 `coords/tile/pixel/path`；`characters` 只表示静态 NPC。
- `terrain.rle` 与 `base.layers.terrain.legend` 提供 floor/wall/void 语义；纹理索引在 `visual.bin`。
- tile 尺度证据：rpg 截图窗口约 1080×830，是 RPG Maker VX Ace 544×416 的 2x 缩放；因此 64 截图像素 = 32 原生像素 = 1 个逻辑 tile，64×64 patch 内的 2×2 是装饰纹理而不是 2×2 个逻辑 tile。
- 当前 `rpg_dungeon_2` 没有可靠 portal 证据，`entities.portals` 显式为 `[]`；不要编造 `X*`。

## 区域覆盖

- 自动区域：对 walkable 做 1 次腐蚀切断走廊，再取连通块 bbox；密集地图会自动合并重叠 bbox。
- 手工覆盖：`config/<map_id>.regions.json`，优先级最高；格式见 `config/README.md`。

## 存储迁移与交付

旧地图一次性迁移到 chunks/ 布局：

```powershell
node lib/mapforge.js migrate-layout --all --out maps
```

迁移后生成 regions/chokes/derived routes 并产出交付物：

```powershell
node lib/mapforge.js derive --all --out maps
node lib/mapforge.js finalize --all --out maps
```

`migrate-layout` 会写入稳定 game ID、实体 audit、chunks/ + stride 8；`derive` 生成 regions/chokes/routes/distances；`finalize` 生成 `preview.png`、`preview.svg`、`validation.json`、`README.md`。

## 导入格式

### CSV

- 数字：`0 = 墙`，`1 = 可走`。
- 字符：`.`、空格、`1 = 可走`；`#`、`X`、`x`、`0 = 墙`。
- 行宽必须一致；未知字符按墙处理并给出 warning。

### JSON

```json
{
  "width": 20,
  "height": 12,
  "walkable": ["....", ".##."],
  "terrain": [0, 1, 1, 0],
  "entities": {
    "spawns": [{ "id": "S1", "pos": [1, 1] }],
    "pois": [{ "id": "P1", "pos": [8, 8], "kind": "shop", "name": "Iron Shop" }]
  },
  "regions": [
    { "id": "R1", "name": "room", "polygon": [[0, 0], [4, 0], [4, 4]], "tags": ["safe"] }
  ]
}
```

`walkable` 支持行字符串、二维数组或一维 0/1 数组。

### TMX / LDtk

- TMX：`collision/wall/solid/blocked` 为实体障碍，`walkable/floor/ground/nav` 为可走层。
- 支持 `csv`、`base64`（`zlib`/`gzip`/`zstd`）和 XML `<tile>` 数据。
- LDtk：选择 `IntGrid` 层；`--level` 选择关卡；实体转 `spawns`/`pois`。
- 不支持 infinite map、外部 tileset 图像解码。

## 查询与导航

- `MapIndex`：实体 ID、name、kind/group、坐标解析，`resolve("P1")`/`resolve("12,8")`。
- `renderCard`：固定 section 顺序；brief/full/region；超限 top-k；RULE 含 terrain legend。
- `astar`/`dijkstra`：grid4/grid8，对角代价 √2，`corner_cutting` 可配置，支持 cost 层。
- `computeRoute`：栅格路线、地标、代价、步骤。
- `computePlatformRoute`：平台图 A*，jump/drop 边，返回平台序列和 jump link。

## DSH Web 插件

本包同时是一个 Cordis bundle，只提供 `map` / `nav` 两个模型工具（截图建图是 `map({op:"build"})`）。插件代码在 `src/plugin.ts`，构建后入口是 `lib/plugin.js`；`plugin/` 目录只放插件图标和语言文件。

### 安装与启用

开发期用隔离的 DSH home，避免污染真实 profile：

```powershell
cd <path-to-dsh-map>
npm install
npm run build

$env:DSH_HOME = "$PWD\.dsh-dev"
$env:DSH_MAP_ROOT = "$PWD\maps"
dsh plugin --profile web add "link:$($PWD.Path)"
dsh web --no-open
```

从 npm 安装（不需要 clone）：

```powershell
dsh plugin --profile web add mapforge
dsh web --no-open
```

两者装的都是同一个插件，区别只有来源：`link:` 指向本地工作副本（改代码立即生效），
`mapforge` 指向 npm 上的发布版本。卸载分别用
`dsh plugin --profile web remove "link:$($PWD.Path)"` 与
`dsh plugin --profile web remove mapforge`。

npm 包名是 `mapforge`，但插件在 DSH 中的 id 仍是 `dsh-map`——设置页 section、
`map` / `nav` 工具名、`dsh-map/*` 协议标识与地图根目录 `~/.dsh/dsh-map` 都不变，
因此升级只是换安装来源，不动已有数据和配置。

npm 包自带示例地图 `rpg_dungeon_2`（已冻结，status=completed）。安装后如果不设置
`DSH_MAP_ROOT`，插件会先找当前工作目录下的 `maps/`，再找包内的 `maps/`；
包内地图位于 `<node_modules>/mapforge/maps`。

### 地图根目录

插件按以下顺序解析地图库：

1. `DSH_MAP_ROOT`
2. 插件配置 `root`
3. 当前工作目录下的 `maps/`
4. 包内 `../maps`
5. `$DSH_HOME/dsh-map/maps`

推荐显式设置 `DSH_MAP_ROOT`，避免不同工作目录下读到不同地图库。

包内地图因为随包发布，第 4 步（`../maps`）在 npm 安装下通常就能命中；
这就是「装完即有图」的原因。

### 插件配置

`cordis.patch.yml` 默认把唯一随仓库发布的 `rpg_dungeon_2` 作为默认地图；其他地图由使用者的 map root 提供。

```yaml
- insert:
    - id: dsh-map
      name: mapforge
      config:
        defaultMap: rpg_dungeon_2
```

> 行名必须是**裸包名**（`mapforge`）：DSH 只对裸包名的 loader 行扫描 `dsh.client` 并加载浏览器半侧。写成 `mapforge/plugin` 时主机侧仍能启动，但设置页不会出现。`id` 仍是 `dsh-map`，这是插件身份而不是包名。
配置还支持 `security`，可覆盖 `mode`、`roots`、`deny`、`limits`、`audit` 等安全字段。默认读取需要 DSH approval；缺少 approval 时 fail closed，不会静默放宽权限。

完整参数（插件配置、root 解析顺序、环境变量、安全限额与拒绝清单）见 [PARAMS.md](PARAMS.md)。

### 设置页（G7）

浏览器半侧是一个独立 bundle（`lib/client.js`），由 esbuild 产出 DSH 的 `window.__ModuleLoader__.load` IIFE 外壳，不引入第二套前端工具链。它注册 `settings.section`（id `dsh-map`，标题「地图」），包含五个标签页：

| 标签 | 内容 |
|---|---|
| 概览 | 版本/schema、地图目录、地图数、实体数、DYN actors、LOG events、归档天数、健康项 |
| 地图 | 地图列表、单个地图详情（尺寸、hash、freeze、DYN/LOG、校验汇总）、只读 SVG 预览 |
| 导入 | CSV / JSON / TMX / LDtk / 截图目录；先「校验并计划」再「确认写入」 |
| 冲突 / 回滚 | DYN 冲突记录、可回滚目标、冻结当前版本 |
| 诊断 | 现场 selfcheck：存储、文件 hash、HPA 导航 p95 |

模型下载**不在本轮**，页面不渲染任何占位或禁用按钮；它属于 G8 与 VLM 一起做的能力。

Host 侧暴露为 Typert Remote 命名空间 `mapAdmin`，走**显式 strict 注册**（`ctx.typert.register`）而不是 `@Remote` 装饰器，因为装饰器是 TC39 语法，esbuild 与 Node 的类型剥离都不接受：

- 描述符集中在 `src/host/admin-descriptors.ts`，Host 注册与浏览器 `$mount` 共用同一份，端点名、参数顺序、结果 codec 不会漂移。
- `src/host/admin-remote.ts` 的 `MapAdminService` 在实例上带 `typertRemote` 绑定；Gateway 每次派发都会校验 `service === instance`、`serviceKey`、`namespace`。
- 浏览器侧方法返回 `RemoteResult<T>`（`{ok,value}` / `{ok,error}`），页面在一处解包。

注册顺序有一条硬规则：**必须用 `ctx.slots.inject('settings.section', …)` 等槽位被声明**，直接 `ctx.slots.register` 会抛 `slot "settings.section" is not declared`，而该异常发生在 `apply` 内，会让整个导航条目静默消失。接线逻辑因此独立在 `src/client/wiring.ts`（不依赖 React，可在 Node 里测）。

另有两处契约容易踩：

- **槽位贡献必须是 React 组件**。DSH 用自己的渲染器 reconcile，组件返回 DOM 节点会在 reconcile 时抛错、整块空白。图标因此用 `createElement('svg', …)` 构造。
- **命名空间异步就绪**。`$mount` 只授予端点，`remote.mapAdmin` 由子 fiber 随后提供；用 `ctx.inject(['remote.mapAdmin'], …)` 等待，并把它交给页面，**不要**让条目注册依赖它。

显示密度由 `mode` 控制（`lite` 默认，只显示概览/地图；`advanced` 追加导入/冲突回滚/诊断），设置页右上角可即时切换，配置里的 `mode` 只决定初始值。

`token` 与 cache 命中率**只记录不设门禁**：`src/map/token-observer.ts` 把每次 `map`/`nav` 答案的字符数、估算 token、耗时追加到 `maps/<id>/log/tokens.jsonl`，概览页显示汇总。估算按「CJK 每字 1 token、其余 4 字符 1 token」，同时保留 `chars` 以便日后用真实分词器重算。

插件配置在 `src/config.ts` 校验：未知字段、非字符串 root、空 root、非法 `defaultMap`、未知 `mode` 一律抛 `ConfigError` 并指出字段，不静默降级。

导入是两段式：`planImport` 只解析源文件、在内存里构建候选地图并登记 15 分钟、单次使用的票据，**不写地图目录**（截图的网格、校准、hash 都是内存中的候选）；`commitImport` 重新解析后写入。路径永远相对已批准的输入 root，由 `SafeFs` 做边界检查。

计划里给出的 hash 是**新图**的 content hash（与 `commitImport` 写入的 draft 一致）；它不是「覆盖已有地图后的版本号」——重新导入已存在的 `map_id` 时，内容变化才会生成更高版本；内容与当前 draft 完全一致时版本号不变，content hash 只取决于内容。

回滚由版本快照支撑：`save` 在内容变化、写入新版本**之前**，把旧版本存到 `versions/<hash-hex>.json` 连同同名 `chunks/`（每图保留最新 5 份）；`rollback` 用快照恢复成一个新版本，并把来源记进 `meta.parent_version`。它有三条诚实的拒绝：地图已 `completed`（冻结后不可替换）、目标哈希等于当前版本、或该哈希没有快照（快照功能上线前的版本没有副本）。

```powershell
# 验证 Host 是否真的暴露了端点（无需浏览器）
$env:DSH_HOME = "$PWD\.dsh-dev"
dsh --profile web --no-open
# 启动日志后访问 http://127.0.0.1:<port>/?token=...
# 设置 → 地图
```

### `map` 工具

读取地图并回答空间查询。所有操作都基于 `WorldSnapshot`：

```text
BASE + 可选 VAR + DYN
```

| op | 用途 |
|---|---|
| `status` | 地图版本、尺寸、hash、DYN rev/主角位置 |
| `list` | 列出地图库 |
| `card` | 输出 brief/full/region Map Card；`view` 可覆盖 VIEW 投影 |
| `near` | 查询指定坐标/实体附近的对象 |
| `search` | 按 id、name、kind 搜索 |
| `where` | 解析实体或坐标所在位置 |
| `build` | 从截图/拼接图生成地图（离线建图，见下节） |

示例：

```text
map({op:"status", map_id:"rpg_dungeon_2"})
map({op:"card", map_id:"rpg_dungeon_2", scope:"brief", focus:"C1"})
map({op:"near", map_id:"rpg_dungeon_2", at:"C1", radius:6})
map({op:"search", map_id:"rpg_dungeon_2", q:"npc"})
map({op:"where", map_id:"rpg_dungeon_2", at:"C1"})
```

> 路线实体（如 `R.S1_C2`）的位置是两端点之间的合成中点（`where` 的 meta 带
> `synthetic: true`），仅用于展示/`where`/`near`。把它作为 `route`/`reach` 端点时按 floor
> 落到包含它的格；如果该格是墙（如 `rpg_dungeon_2` 的 `R.S1_C2` 中点 `(4.5,9)` →
> `(4,9)`，是墙格），`route` 返回 `NO_PATH` 属预期行为，路径端点请使用实际实体
> （如 `S1` / `C2`）。`where` 对小数坐标会标出吸附格：
> `AT (4.5,9) cell=(4,9) map=rpg_dungeon_2`。

### `nav` 工具

计算路线或回答可达性。省略 `from` 时默认从 DYN 主角当前位置出发；没有主角时回退到出生点。

| op | 用途 |
|---|---|
| `route` | 计算路线并返回地标、代价、步骤；可选 `theta`、`corner_cutting`、`landmarks` |
| `reach` | 判断两点是否可达 |
| `nearest` | 找最近实体 |
| `why` | 输出路线解释 |
| `interact` | 交互查询：`proximity` / `raycast` / `mouse` / `graph` |
| `field` | Dijkstra/flow field 路径场 |
| `lane` | 车道/样条路线 |
| `cross` | 跨图传送路线 |

`route` 的缓存键包含地图/VAR/DYN hash、移动模型、有效 `corner_cutting`、`theta`/`hpa`/`jps`、地标数量和端点；命中时返回与 miss 相同的步骤、地标、算法与失败原因。改任何一个选项都会重新计算。

示例：

```text
nav({op:"route", map_id:"rpg_dungeon_2", to:"C2"})
nav({op:"reach", map_id:"rpg_dungeon_2", from:"S1", to:"C2"})
nav({op:"nearest", map_id:"rpg_dungeon_2", at:"C1", kinds:["npc"]})
nav({op:"why", map_id:"rpg_dungeon_2", to:"C2"})
```

> **当前落地的工具面**：设计文档 §8.4.1 的 `update` / `mark` / `delta` / `verify` / `selfcheck` / `import` / `export` 尚未做成模型工具。写操作走 CLI（`mapforge`）或设置页导入；`selfcheck` 在设置页「诊断」；`interact` 在 `nav({op:"interact"})`。这里按现状写，避免把「设计目标」误读成「已实现」。

**单向与梯子**：横版单向平台的方向由有向 `jump_link`（`from`→`to`）表达，平台路网已按此建边；`platform.one_way` 与 `layers.one_way` 是预留字段，网格 A*/JPS/HPA 不读 `layers.one_way`。梯子已实现为 `layers.ladders` 位图，且梯子格同时并入 `walkable`（store、`validateBase`、VAR 合并三处校验），因此普通网格寻路无需特殊处理即可走梯子；当前只支持双向梯子。移动平台尚未实现（没有时间窗图）。

平台路线对「不可能」的跳转是 fail-closed：`requires` 里的能力不满足、记录的高度不满足 `maxJumpHeight`、记录的水平距离不超 `maxJumpDistance` 时，该边直接被排除，结果里带 `rejected: [{from,to,reason}]`。`clearance` **不参与判定**——它只记录起跳点头顶空间，单靠一个数字无法判断某条弧线是否真的能穿过地形，猜错会否掉合法跳跃；该字段保留给视觉层。`nav` 可用 `abilities:["jump","double_jump"]` 覆盖角色能力。

### `map({op:"build"})`：截图建图

`map({op:"build", ...})` 从截图或已拼接图片生成结构化 BASE、visual 数据和唯一地图图片。视觉建图是离线操作，不要在运行时每帧调用；旧的 `map_image` 独立工具已合并进 `map`，插件只注册 `map` / `nav` 两个模型工具。

参数：`map_id`、`input_dir` 或 `stitched`，以及 `pattern`、`name`、`game`、`game_name`、`tile`、`characters`、`no_characters`、`max_shift`、`no_crop`、`dedup`、`source_scale`。

错误码：

| code | 含义 |
|---|---|
| `BAD_REQUEST` | 工具参数缺失或形状错误 |
| `IMAGE_INVALID_ARGUMENT` | sourceScale/dedup 等参数非法 |
| `IMAGE_INVALID_CHARACTERS` | characters 种子格式非法 |
| `IMAGE_NO_INPUT` | 没有匹配的截图或输入 |
| `IMAGE_TOO_MANY_FILES` | 输入图片数量超限 |
| `IMAGE_UNSUPPORTED_IMAGE` | 图片无法解码或通道不支持 |
| `IMAGE_TOO_LARGE` | 图片像素/大小超限 |
| `IMAGE_EMPTY_GRID` | 检测不到有效网格 |
| `IMAGE_STITCH_FAILED` | 截图无法拼接 |
| `IMAGE_CHARACTERS_REQUIRED` | stitched 输入缺少 characters 或 --no-characters |
| `IMAGE_MULTIPLE_PLAYERS` | 多个 player seed |
| `ABORTED` | 调用被取消 |
| `INTERNAL` | 未分类的内部错误 |
| `FS_*` | SafeFs 路径/权限错误 |

### DYN / VAR 在工具中的行为

- `map status` 会显示 DYN rev、主角位置和 actor 数量。
- `map near/search/where` 会包含 DYN actor；`last_known`/`inferred` 带 `?`，`conflict` 带 `!`，过期 actor 默认不返回。
- `card` 会输出 `DYN` 段，显示状态和置信度。
- `nav` 默认使用 DYN 主角位置；DYN 中没有主角时使用出生点。
- `map` / `nav` 支持 `context` 激活 VAR：
  ```text
  map({op:"near", map_id:"rpg_dungeon_2", at:"C1", context:{quests:{Q12:"done"}}})
  nav({op:"route", map_id:"rpg_dungeon_2", to:"C2", context:{quests:{Q12:"done"}}})
  ```
  不传 `context` 时只读 BASE + DYN。

### 只读与安全边界

- `map` / `nav` 不修改 BASE、VAR、DYN 或 `log/events.jsonl`；仅向 `maps/<id>/log/tokens.jsonl` 追加一行 token 遥测（只记录、不设门禁、失败只 warn）。可以并发读取同一 `DSH_MAP_ROOT`；同进程内对同一地图的追加按队列串行。
- `log/events.jsonl` 只由 CLI、DYN 写入和显式 `log append` 产生；查询本身不写事件日志。token 遥测是独立文件，不是事件日志。
- `map({op:"build"})` 会写地图目录，属于离线建图操作；同一 `map_id` 只能有一个 writer。
- 所有文件访问经 SafeFs；路径越界、凭据文件、`.audit/` 目录和系统文件会被拒绝。
- 常见错误：`MAP_NOT_FOUND`、`UNKNOWN_ID`、`OUT_OF_BOUNDS`、`BAD_REQUEST`、`FS_APPROVAL_UNAVAILABLE`。

## 并发与多 Agent

- `map` / `nav` 查询不修改地图数据；token 遥测是唯一写入，按地图串行追加。
- 同一 `map_id` 只能有一个 writer；不要并发运行 `vision` / `build-image` / `freeze`。
- `MapStore` 同一 `map_id` 的 `load/save/freeze` 串行；跨进程仍遵循单写者。
- 视觉建图是离线一次性操作，不进入运行时每帧循环。

## 当前状态

- M0 基线、M1 查询/导航、M2 DSH Web 插件、M3 SMB1 视频建图、M4 文件导入已完成。
- P0：校准、内容 bbox、tile 尺度、感知去重、语义地形已完成。
- P1：chunks/stride 8、稳定 game ID、实体 audit、regions/chokes/routes、validation、preview、地图 README 已完成。
- 全库 hash profile：`dsh-map/hash/2`；`mapforge verify --all` 通过。
- `smb1_1_1` v5：191×15，solid 550，platforms 65，pipes 6，jump links 274；S1→G1 35.4t / 21 jumps；content `sha256:6cabf67f…`。
- `rpg_dungeon_2` v12：14×18，tile 64，walkable 124，coverage content 0.798 / walkable 0.617；C2 `[8,15]` 为静态 NPC，C1 主角在 `dyn/state.json` @ `[1,3]`；4 regions、7 chokes、1 route；纹理 22/201；content `sha256:5f4463a1…`、visual `sha256:ab5ed1a9…`、files `sha256:1e47ca17…`。
- `rpg_demo_01` v7：100×100，6 regions、1 choke、3 routes。
- M5：DYN/VAR/LOG V2 已完成；LOG 轮转/压缩已完成。M6 已完成核心视角层（`ViewProfile` / `RenderFrame` / 六视图 / `mapforge view`）、Map Card V2 与单文件 HTML viewer；`grid_fp` / `point_click` 投影与 `nav({op:"interact"})` 交互查询已完成。
- DYN V2 支持 `dyn/2` facts、TTL/置信度投影、`expected_rev` + actor `version` 冲突、WorldSnapshot、`map/nav/card/preview` 联动与 B-25；`dyn/1` 保持只读兼容；新增 `DynWriter`、`dyn sweep`、四道纯函数闸、`dyn candidates/promote/demote`。
- LOG V2 支持 `log/events.jsonl` append-only、seq 连续性、事件 schema 校验、`log append/list/tail/verify/replay/metrics`、冲突事件与 B-26；replay 为纯内存只读。新增 `log rotate/compress/segments`：按段切分、跨段 seq 连续、zstd 压缩（无 zstd 回退 gzip）并逐字节校验。测试数量以 `npm test` 输出为准。
- G7 设置页已完成：Host 侧 `mapAdmin` Remote（`overview/maps/detail/card/preview/planImport/commitImport/rollbackTargets/rollback/freeze/selfcheck`），浏览器侧 `settings.section` 五个标签页，两段式导入，诚实的回滚语义；模型下载明确留到 G8，页面不渲染占位。`npm run build` 产出 `lib/client.js`（约 36 KB），不引入 tsdown。
- 修复设置页导航条目不出现：`settings.section` 必须经 `ctx.slots.inject` 等槽位声明后再注册，否则 `SlotCore.register` 抛错并让整个条目静默消失；同时把分区注册与 Remote 挂载解耦，Remote 失败只让页面显示「地图服务未连接」。接线逻辑独立到 `src/client/wiring.ts`，并新增 `tests/client-page.test.ts` 用带声明校验的 stub context 跑真实接线路径。导航位置 `order: 20`，补齐 `settings.section.icon` 与 `zh`/`en` 文案。
- 既有地图的 `validation.json` 已统一重算到 B-26；无日志时 B-26 为 skip。`validation.json` / `README.md` / `preview.*` 不进入 `files_hash`，静态 hash 未变。
- VAR 第一版支持 `quest/save`、`all/any/not`、chunk/entity/portal/region diff、`var_set_hash`、只读合并快照与 B-24；示例见 `maps/rpg_dungeon_2/var/q12_done.json`。
- 插件审批服务改为懒解析：`apply()` 不再固化 `approval`，晚挂载的服务在每次审批时实时获取，修复 `FS_APPROVAL_UNAVAILABLE`；服务始终缺失时仍 fail closed。新增 3 条时序回归测试；测试数量以 `npm test` 输出为准。

## 安全 / 文件访问（Security / file access）

- 所有文件读写经 `SafeFs`（`src/security/`）：路径规范化、root 边界、symlink/junction 逃逸检查、读/写/目录大小限制。
- 读取使用 open-handle：打开后重新 `realpath` 并 `fstat`，路径在解析与打开之间变化会拒绝；`nlink > 1` 的硬链接文件返回 `FS_HARD_LINK`。
- ffmpeg 只信任 `tools/ffmpeg/` 自带程序或 `DSH_MAP_FFMPEG_ROOT` 指定目录；`--ffmpeg` / `DSH_FFMPEG` 指向其他目录会返回 `FFMPEG_NOT_ALLOWED`，视频 URL 直接拒绝。
- 默认 root：store root（默认 `maps/`）读写，同级 `config/` 只读；`DSH_MAP_ROOT` 或插件配置 `root` 指向的目录就是 store root。
- 默认 deny：凭据/密钥（`.credentials.yaml`、`auth.json`、`.env*`、`*.pem`、`*.key`、`id_rsa`、`.npmrc` 等）和游戏存档（`*.sav`、`save*`、`saves/**`）；`.dsh-dev/.credentials.yaml` 也被 deny。
- `.audit/security.jsonl` 是安全审计日志：`MapStore.list` 忽略它，content/files hash 排除 `.audit`；它不是地图数据，不要手工编辑。根目录不可读时 `MapStore.listWithStatus()` 返回 `degraded: true` 并写审计，工具结果会显示 `DEGRADED`，不会静默空列表。
- `MapStore.list()` 已标记 deprecated；生产环境（非 `NODE_ENV=test|development`）根目录失败抛 `MAP_STORE_DEGRADED`，开发/测试只 warn 并返回 `[]`。内部调用已改用 `listWithStatus()`。
- 库函数 `importFile` / `loadRgb` / `loadRgba` / `listImages` / `stitchFromImage` / `readFrames` 在生产环境必须传 `safeFs`，否则抛 `ERR_UNSAFE_FS_REQUIRED`；测试用 `NODE_ENV=test` 或显式 `allowUnsafeFallback: true` 才允许原生 fallback。
- 插件默认 `ask` 模式：读取 root 外的 input 需要 DSH approval；`ctx.approval` 缺失时 fail closed（`FS_APPROVAL_UNAVAILABLE`）。
- CLI 使用 `strict` 并关闭审计。显式输入（`--input`、`--stitched`、import 文件、视频文件、`--overrides`）自动获得只读 root；`preview --file` 的父目录自动获得写 root；额外 root 用 `--allow-read DIR` / `--allow-write DIR`。

## 安全边界

- 所有读写限制在工作区（默认 `maps/`）；地图 ID 使用 `^[a-z0-9][a-z0-9_]*$`，阻止路径穿越。
- chunk 目录名由整数坐标生成，不接受用户路径。
- 不注入游戏进程、不读游戏内存、不使用在线反作弊环境。
- 视觉路线只读用户提供的截图/视频；不解析 ROM、不破解 DRM。
- 采样文件 `samples/` 只用于本地测试；`test-resources/` 已从仓库与全部历史中移除，工作副本中仅本地保留。

## License

Apache-2.0。见 [`LICENSE`](LICENSE)。Copyright 2026 刘东岭。
