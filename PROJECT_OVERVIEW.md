# dsh-map 项目总览

最后更新：2026-11-08  
适用范围：`D:\opencode\MAP`  
维护规则：每次新增、删除或修改功能/文件/接口/目录结构后，必须同步更新本文档。

## 1. 项目定位

`dsh-map` 是面向 DSH 的 2D 地图数据层与插件，负责：

- 把游戏地图转换成结构化 BASE（JSON + 分块二进制）。
- 提供查询、空间查询、路线导航和 Map Card。
- 从截图/视频生成结构化地图、visual 数据、唯一地图图片和交付物。
- 通过 DSH 的 `map` / `nav` / `map_image` 工具对外服务。

两类建图来源：

1. 视觉截图/视频建图（主路线）。
2. 文件导入兜底：CSV / JSON / TMX / LDtk，或 RPG Maker `.rvdata2` 解析脚本。

## 2. 当前状态

### 里程碑

- M0：基线、测试、构建。
- M1：查询、栅格导航、平台导航。
- M2：DSH Web 插件。
- M3：SMB1 1-1 视频建图。
- M4：CSV / JSON / TMX / LDtk 导入。
- P0：校准强制、内容 bbox、tile 尺度、感知去重、语义地形。
- P1：chunks 存储/stride 8、稳定 game ID、实体 audit、regions/chokes/routes、validation、preview、地图 README。
- M5：DYN（V2 facts / WorldSnapshot）、VAR、LOG V2（append/replay/metrics/conflict）已完成；LOG 轮转/压缩未完成。M6（多视角/UI）未完成。

### 当前地图

- `smb1_1_1` v5：191×15，solid 550，platforms 65，pipes 6，jump links 274，unknown 0；S1→G1 35.4t / 21 jumps；`game=super_mario_bros`；`screen=[1200,970]`，`affine2d [75,0,38,0,70,7]`；`hash=sha256:6cabf67f…`（profile 2）。
- `rpg_dungeon_2` v12：14×18，tile 64，origin `[0,0]`，canvas `896×1152`，walkable 124，coverage `{canvas:1, content:0.798, walkable:0.617}`；`game=rpg_maker_vxace_dungeon`；`screen=[1660,1725]`，`affine2d [64,0,446,0,64,255]`；C2 `[8,15]` 为静态 NPC，C1 主角在 `dyn/state.json` @ `[1,3]`；4 regions、7 chokes、1 route；纹理 22/201（merged 179，auditPairs 0）；`content=sha256:5f4463a1…`，`visual=sha256:ab5ed1a9…`，`files=sha256:2a020d23…`，`dyn=sha256:c6d9f2b9…`。
- `rpg_demo_01` v7：RPG Maker VX Ace `.rvdata2`，100×100，`game=rpg_maker_vxace_demo`，`none` 校准；6 regions、1 choke、3 routes；`hash=sha256:1bd1f68a…`（profile 2）。

### 当前视觉输出规则

- 静态 NPC 写入 `visual.json` / `visual.bin`；主角只写入 `dyn/state.json` + `dyn/player.png`。
- 不生成 `characters.json` / `characters.png`。
- 唯一静态地图图片：`map.characters.png`（地形 + 静态 NPC，不含主角）。
- 外圈黑边裁掉；地图内部黑底（void）保留。
- 图片只从 `base.json + visual.json + visual.bin + visual.png` 渲染。
- 角色不烘焙进地形 tile；主角格子仍从地形 mask 掉。

## 3. 快速开始

```powershell
cd D:\opencode\MAP
npm install
npm test
npm run typecheck
npm run build
```

## 4. 目录结构

```text
src/map/
  types.ts           BASE 类型、schema 版本
  schema.ts          运行时 schema/枚举/ID/边界校验
  validate.ts        连通性、round-trip、冻结哈希
  store.ts           分块读写、版本、原子写、冻结、manifest
  bitboard.ts        walkable/solid 位图编解码
  rle.ts             terrain RLE
  hash.ts            规范化 JSON + content/visual/files/freeze 哈希
  visual-hash.ts     visual.bin 语义投影哈希
  coord.ts           坐标、仿射/单应、校准、round-trip
  profile.ts         视角/移动/交互规则
  grid.ts            栅格 BFS
  calibrate.ts       从 visual/vision 推导 calibration
  audit.ts           实体审计补齐/缺失统计
  derive.ts          regions/chokes/routes/distances
  validation-report.ts B-01..B-26
  static-boundary.ts  base/visual player 硬拦截
  dyn-store.ts       dyn/state.json + dyn/player.png + dyn_hash
  dyn-facts.ts       dyn/2 facts、TTL/置信度、乐观冲突
  dyn-writer.ts      进程内按地图串行批量写入
  dyn-sweep.ts       TTL 落盘（last_known / 删除过期）
  dyn-gates.ts       四道纯函数闸
  dyn-promote.ts     DYN → VAR 提升 / last_known 降级
  dyn-migrate.ts     旧 player POI/visual 迁移到 dyn
  world.ts           WorldSnapshot（BASE + VAR + DYN 只读视图）
  log.ts             dsh-map/log/1 事件 schema 与校验
  log-store.ts       append-only JSONL、seq/查询/verify
  log-replay.ts      纯内存 replay（只读时光机）
  log-metrics.ts     LOG 只读指标聚合
  var.ts             dsh-map/var/1 schema + 条件求值 + var_set_hash
  var-store.ts       maps/<id>/var/*.json 读写
  merge.ts           BASE+VAR 只读快照
  var-preview.ts     VAR 预览
  preview.ts         SVG 调试图
  preview-image.ts   preview.png 叠加
  deliverables.ts    finalize
  visual-store.ts    visual 数据写入与 meta 哈希
src/import/          CSV/JSON/TMX/LDtk
src/nav/             A*、路线、平台图
src/query/           MapIndex、near/nearest/search/resolve
src/card/            Map Card
src/tool/            map/nav/map_image
src/security/        SafeFs、路径策略、limits、audit、approval、config
src/vision/          SMB1 视频建图
src/image/           截图建图、tile 模型、角色、visual、感知去重
src/cli/             mapforge
src/fixtures/        合成地图
tests/               node:test
tools/               verify-map.mjs / hash-acceptance.mjs
samples/             示例/中间图
config/              校准/regions 覆盖
maps/                运行时地图库（gitignore）
```

## 5. BASE 数据格式

```text
maps/<id>/
├─ base.json
├─ chunks/<cx>_<cy>/
│  ├─ walkable.bin
│  ├─ solid.bin
│  └─ terrain.rle
├─ visual.json / visual.bin / visual.png / map.characters.png
├─ preview.png / preview.svg
├─ validation.json / README.md
└─ meta.json
```

### base.json

- `schema: dsh-map/1`
- `id`、`game`（稳定小写 ID）、`name`、`version`、`hash`、`meta.hash_profile`
- `profile`、`chunk`、`coord`
- `layers.walkable` / `layers.solid`：`{format:"bitboard", path:"chunks", chunked:true, stride:8}`
- `layers.terrain`：`{format:"rle", path:"chunks", chunked:true, legend:["void","floor","wall"]}`
- `layers.regions`：自动/手工区域
- `entities`：spawns/pois/objectives/platforms/pipes/portals/jump_links 等；可带 `audit`
- `derived`：chokes/routes/distances/region_adjacency
- `rules`、`meta`、`ext`
- `ext.game.name`：展示名

### 哈希规范（v2）

- profile：`dsh-map/hash/2`；旧地图仍可按 `dsh-map/hash/1` 读取。
- content hash 前物理删除（不是设为 null）：顶层 `hash/meta/version/name/ext`；`meta` 内 5 个易变键 `status/verified_at/completed_at/completed_by/freeze_hash`，以及 3 个质量/溯源键 `confidence/source/author`。
- 因此 confidence/source/author/version/name/ext 的变化不改变 content hash；同一内容重跑不产生噪声。
- Canonical JSON：递归键排序（UTF-16 code unit）、无空白、数组保序、拒绝 NaN/Infinity、UTF-8；层顺序 `walkable/solid/terrain`，行优先，walkable/solid 0/1，terrain 0/1/2；hash 用解码后的每格 1 字节，不依赖 bitboard LSB-first 位序或 chunk padding。
- `visual_hash`（`dsh-map/visual-hash/2`）：对 visual.json（`dsh-map/visual/3`）+ visual.bin 做语义投影；覆盖 terrain 纹理映射与**静态 NPC** 记录，排除 timings/warnings/atlas 布局/PNG 字节；主角在 `dyn/`，不进入 visual_hash。
- 权责（方案 A 分层）：visual.bin 的 terrain/静态 NPC 语义进入 visual_hash 并参与 freeze_hash；PNG 渲染图仍是派生物，由 meta.files 校验；`dyn/**`、`var/**`、`log/**` 不进入 meta.files / files_hash。
- `freeze_hash`：无 visual 时等于 content hash；有 visual 时为 `sha256("dsh-map/freeze/2\n"+content+"\n"+visual)`。
- `meta.files` 记录所有交付文件 hash；`mapforge verify <id> --files` 与 `tools/verify-map.mjs` 可逐文件校验。
- Phase 4 验收脚本 `tools/hash-acceptance.mjs`（需先 `npm run build`）：删除键 vs null 同 hash、confidence/source/author/version/name/ext 不变 hash、内容变更必变 hash、`verify` 通过。

### 坐标校准

- 2D 地图必须有 `coord.calibration`；视觉地图用 `affine2d`/`homography3x3` + `screen` + `rmse`。
- 非视觉地图用 `{"type":"none","matrix":[],"rmse":0}`。
- 矩阵：tile 左上角 → 像素左上角；`screen_x = tx + x*tile_w`，`screen_y = ty + y*tile_h`。
- `validate` 执行 B-02：1000 点 round-trip，max ≤1 tile、p95 ≤0.5 tile。

### 分块二进制

- 每块固定 64×64；边缘补 0；`stride=8`。
- `walkable.bin` / `solid.bin`：1 bit/tile。
- `terrain.rle`：0=void、1=floor、2=wall。
- `meta.files` 记录每个 chunk 的 SHA256。

### 实体审计

```json
"audit": {
  "source": "vision",
  "confidence": 0.85,
  "version": 1,
  "evidence": "image-build"
}
```

交付地图要求实体/区域/choke/route 100% 覆盖；B-12 检查。

### visual.json

- `canvas`、`tileSize`、`origin`、`grid`
- `screen`、`calibration`
- `sourceBounds`、`contentBounds`
- `rawTextures` / `uniqueTextures` / `mergedTextures` / `dedupAuditPairs`
- `coverage: {canvas, content, walkable}`
- `characters[].source`：detected/seed + coords/tile/pixel/path
- `atlas`、`binary`、`renders`、`timings`、`warnings`
- `source`：截图/stitched，可选 `pixelScale/nativeTileSize`

### meta.json

- `schema`、`map_id`、`version`、`status`、`hash`、`hash_profile`、`hashes`（content/visual/files/freeze）、`freeze_hash`
- `source`、`game`、`created_at`、`updated_at`
- `tool: {name, version}`
- `validation: {pass, fail, skip}`
- `visual`
- `files`：base/chunks/visual/vision/preview/validation/README 哈希

## 6. 截图建图流水线

```text
连续截图
  ↓ 配准 / 合成中间图
内容 bbox 裁黑边 + tile 网格检测
  ↓ 网格对齐、origin 归一 [0,0]
角色检测（多帧/seed）+ mask
  ↓ 固定 64×64 网格切图
感知去重（pHash + 直方图 + 平移容忍 SSIM + 并查集）
  ↓ atlas + walkable + floor/wall 语义
base.json + chunks/ + visual.*
  ↓ derive regions/chokes/routes
derive → layers.regions + derived
  ↓ finalize
preview.png/preview.svg + validation.json + README.md
```

关键规则：

- 不按单 tile bbox/居中；固定步长 64。
- tile 尺度按截图空间记录；rpg 2x 缩放，64 截图像素 = 32 原生像素 = 1 逻辑 tile。
- 感知去重默认 95%；同 kind 才比较；并查集传递闭包；唯一纹理自检 `dedupAuditPairs=0`。
- 自动区域：walkable 腐蚀 1 次 → 连通块 bbox；密集地图合并重叠 bbox；`config/<id>.regions.json` 覆盖优先。
- `preview.png` 以 `map.characters.png` 为底图，叠加 walkable、区域、K、R、路线、实体 ID。
- `preview.svg` 为矢量/调试备份，嵌入地图图片并保留叠加层。

## 7. DSH 插件

工具：

- `map`：status/list/card/near/search/where
- `nav`：route/reach/nearest/why
- `map_image`：build

开发环境：

```powershell
npm run build
$env:DSH_HOME='D:\opencode\MAP\.dsh-dev'
$env:DSH_MAP_ROOT='D:\opencode\MAP\maps'
dsh web --no-open
```

地图根解析顺序：`DSH_MAP_ROOT > config.root > 当前目录 maps/ > 包内 ../maps > $DSH_HOME/dsh-map/maps`。

## 8. 当前地图：rpg_dungeon_2

```text
maps/rpg_dungeon_2/
├─ base.json
├─ chunks/0_0/walkable.bin
├─ chunks/0_0/terrain.rle
├─ visual.json / visual.bin / visual.png / map.characters.png
├─ preview.png / preview.svg
├─ validation.json / README.md
└─ meta.json
```

- version：11
- status：draft
- game：`rpg_maker_vxace_dungeon`
- size：14×18；tile 64；origin `[0,0]`；canvas `896×1152`
- screen：`[1660,1725]`；calibration：`affine2d [64,0,446,0,64,255]`，rmse 0
- chunk：64×64 × 1×1，stride 8
- walkable：124；coverage：`{canvas:1, content:0.798, walkable:0.617}`
- S1 `[1,3]`；C1 `[1,3]`；C2 `[8,15]`
- terrain tiles：22（raw 201，merged 179，auditPairs 0）
- regions：4；chokes：7；routes：`R.S1_C1`、`R.S1_C2`、`R.C1_C2`
- validation：13 pass / 0 fail / 5 skip
- `map.characters.png`：896×1152，278,605 bytes

## 9. 测试与性能

门禁：

```powershell
npm test
npm run typecheck
npm run build
node lib/mapforge.js validate rpg_dungeon_2
node lib/mapforge.js validate smb1_1_1
```

当前结果：

- npm test：150 pass / 0 fail
- typecheck、build：通过
- 全库 12 张地图 validate：OK
- 全库 12 张地图 verify：OK（profile `dsh-map/hash/2`）
- rpg_dungeon_2 / smb1_1_1 / rpg_demo_01 acceptance：PASS（删除键 vs null、confidence 噪声、内容变更敏感）
- 全库 validation.json：0 fail

性能：

- stitched build（裁边 + 感知去重 + derive/finalize）：约 600–700ms。
- 13 张截图 build：约 0.9s。
- 运行时 load + index + route + card：约 5–10ms。

## 10. 接口与约定

```ts
interface ToolResult {
  text: string;
  meta: Record<string, unknown>;
}
```

- `text` 给模型；`meta` 给宿主；错误用 `meta.code`。
- MapImageArtifact 等价字段在 `map_image` meta 中返回，包含 screen/calibration/coverage/textures/characters。

验证报告：

```ts
interface ValidationReport {
  schema: 'dsh-map/validation/1';
  map_id: string;
  version: number;
  hash: string;
  hash_profile: string;
  hashes: { content: string; visual: string | null; files: string | null; freeze: string | null };
  hash_spec: Record<string, unknown>;
  file_issues: Array<{ path: string; code: string; expected?: string; actual?: string }>;
  generated_at: string;
  summary: { pass: number; fail: number; skip: number };
  checks: Array<{ id: string; name: string; status: 'pass'|'fail'|'skip'; metric?: string; expected?: string; details?: string }>;
}
```

## 11. 已知限制

1. 截图直接重建与 stitched 结果可能有 1 tile 级差异；canonical 使用 `--stitched`。
2. 角色 sprite 从单 tile 提取，极端情况下可能裁掉顶部几像素。
3. `meta.files` 已记录并可经 `verify` / `tools/verify-map.mjs` 逐文件校验；日常 `load` 默认只对 completed 地图做 critical 校验，完整字节校验需显式 `verify --files`。
4. LOG 轮转/压缩、DYN 自动提升/降级规则、跨地图门/传送、多视角/UI、真实 DSH Web 全流程联调未完成。
5. `map.png` 已移除；需要无角色地形图时临时用 `renderMapImage(...,{characters:false})`。
6. 网格推导的 `rmse=0` 是精确映射值，不是实测拟合残差。
7. 旧布局地图必须先运行 `migrate-layout`；旧校准先运行 `calibrate`；旧 hash profile 用 `rehash` 升级。
8. 内容裁切会裁掉墙体外沿约 20px 装饰 overhang；碰撞/语义不受影响。
9. `--dedup` 极端光照下可能误合并；可用 `--dedup 0` 关闭感知合并。
11. 自动 regions 在密集地图会合并重叠 bbox；精细区域用 `config/<id>.regions.json`。
12. `rpg_dungeon_2` 无可靠 portal 证据，`entities.portals` 显式 `[]`。
13. B-06 无 golden 通道时基于派生 chokes；不适用的 B-13/B-14/B-15/B-17/B-18 标记 skip 并写原因；B-21 对非视觉地图 skip，B-22 无文件校验输入时 skip。

## 12. 安全边界

- 所有文件访问经 `SafeFs`；默认 store root（`maps/`）读写、`config/` 只读；deny 凭据、密钥与存档。
- 读取使用 open-handle + `fstat`/重新 `realpath`；硬链接 `nlink > 1` 返回 `FS_HARD_LINK`。
- ffmpeg 只允许 `tools/ffmpeg/` 或 `DSH_MAP_FFMPEG_ROOT`；视频 URL 拒绝。
- `.audit/` 是安全审计目录，`MapStore.list` 忽略、hash 排除，不作为地图数据；根目录不可读时 `listWithStatus()` 返回 `degraded: true` 并写审计。
- 库函数生产环境必须传 `SafeFs`，否则 `ERR_UNSAFE_FS_REQUIRED`；测试用 `NODE_ENV=test` 或 `allowUnsafeFallback`。`MapStore.list()` deprecated，生产根失败抛 `MAP_STORE_DEGRADED`。
- 地图 ID `^[a-z0-9][a-z0-9_]*$`；chunk 目录由整数坐标生成。
- 不注入游戏进程、不读游戏内存、不绕过 DRM/反作弊。
- 视觉建图只读用户提供的截图/视频。
- `maps/`、`.work/`、`.dsh-dev/` 被 gitignore；credentials 不要外传。

## 13. 会话与资料规则

- 新会话先读 chat memory、AGENTS.md、README.md 和任务状态。
- 大规划先用 anysearch 搜索论文/工具/资料。
- 禁止幻觉：结论必须来自实际命令、文件内容或可复现验证。
- Chat memory 只保留 Request/Outcome/Verification/Next（6–8 行）；不写命令输出、逐步过程、临时路径和废弃尝试。
- 每次改动后更新本文档。

## 14. 变更记录

### 2026-11-09

- 静态/动态分层：`base` / `visual` 禁止 player；新增 `src/map/static-boundary.ts`，player POI 抛 `ERR_PLAYER_IN_BASE`，visual player 抛 `ERR_PLAYER_IN_VISUAL`；`MapStore.load` / `save` / `verify` 硬拦截。
- 新增 `src/map/dyn-store.ts`：`dyn/state.json` + `dyn/player.png`，`dyn_hash` 绑定 `base_hash`、actors 与 sprite 字节；新写入 `dyn/2`，`dyn/1` 只读兼容；`dyn/**` 不进入 `meta.files` / `files_hash` / MapSet manifest。
- 新增 `src/map/dyn-migrate.ts` 与 `mapforge dyn migrate`：从旧 `base.pois` / `visual.json` / `visual.bin` / `visual.png` 提取 player，重建 visual（schema `dsh-map/visual/3`），写 dyn，重派生并重算 hash。
- `visual_hash` 升到 `dsh-map/visual-hash/2`，只覆盖静态 NPC；新增 B-23 static/dyn boundary、B-24 VAR overlay、B-25 DYN facts、B-26 LOG integrity；`mapforge verify --dyn` / `dyn verify` / `var validate` / `log verify`。
- `rpg_dungeon_2` 完成迁移：version 11→12，player C1 从 base/visual 移入 `dyn/`，content/visual/files/set hash 一次性变更；其余 11 张图不变。
- `buildImageMap` 的 player seed / 自动检测结果路由到 dyn，静态 atlas / `map.characters.png` 只保留 NPC；README 重建命令从 dyn 读取 player seed。
- 新增 `src/map/var.ts` / `var-store.ts` / `merge.ts` / `var-preview.ts`：`dsh-map/var/1` 条件覆盖补丁，第一版 scope `quest|save`，支持 `all/any/not` + quest/save/flag。
- VAR 按 priority 排序，同一 tile/entity/portal/region 冲突抛 `ERR_VAR_CONFLICT`；`var_set_hash` 使用稳定 key 排序，`BASE+VAR` 合并为只读快照，`var/**` 不进入 files hash。
- 新增 `mapforge var list|show|write|validate|hash|preview` 与 B-24 VAR overlay；`rpg_dungeon_2/var/q12_done.json` 示例：Q12 完成后打开 `[5,3]` 东墙。
- DYN 升级 `dsh-map/dyn/2`：actor 扩展为运行时事实（kind/state/conf/ttl/timestamps/zone/source/version/blocking），保留 `dyn/1` 只读兼容；新增 `dyn-facts.ts` TTL/置信度投影与 `expected_rev` + actor `version` 乐观冲突（`ERR_DYN_CONFLICT`）。
- 新增 `mapforge dyn show|list|set|move|remove|apply|expire|upgrade`；DYN 写入仍经 SafeFs，只允许 `maps/<id>/dyn/`。
- 新增 `world.ts` WorldSnapshot（BASE + 可选 VAR + DYN 只读视图）；`MapIndex` 叠加 DYN actor，`map` / `card` / `near` / `search` / `preview` 读取它，`nav` 省略 `from` 时默认从主角出发并回退出生点；`map` / `nav` 支持 `context` 激活 VAR。
- 新增 B-25 DYN facts、B-26 LOG integrity 校验；B-23 保持 static/dyn 边界。既有地图 `validation.json` 已统一重算到 B-26（无日志时 B-26 skip）；`validation.json` / `README.md` / `preview.*` 不进入 `files_hash`，静态 BASE/VAR/hash 未变。
- 新增 `dyn-writer.ts`（进程内按地图串行批量写入）、`dyn-sweep.ts`（TTL 状态落盘/删除过期）、`dyn-gates.ts`（四道纯函数闸）；冲突事件补充 expected_rev / expected_version。
- 新增 `dyn-promote.ts` 与 `mapforge dyn candidates/promote/demote`：显式把 DYN 实体提升为 VAR 补丁，检查 BASE/region/derived 保留 ID；demote 写回 `last_known`；提升/降级写 `action_result` LOG。
- DYN promotion 第一版不自动改 BASE，不做自动提升规则；`--when` 必填。
- 新增 `src/map/log.ts` / `log-store.ts`：`dsh-map/log/1` JSONL 事件、append-only、seq 连续性、`log append/list/tail/verify/replay/metrics`、B-26；`log/**` 不进入 files hash/MapSet/package。
- DYN CLI 的 `set/move/remove/apply/expire` 自动写 `dyn_write` / `dyn_expire` / `entity_despawn` 事件；DYN 冲突追加 `conflict` 事件。
- LOG V2 新增 `log replay`（纯内存只读时光机）与 `log metrics`；`dyn_write` payload 补齐 state/ttl/blocking/version/sprite/origin/时间戳，支持按 `--at` 重建 DYN facts。
- LOG replay 支持 `--context` 合并 VAR 到只读快照，并支持 `--from/--to` 在回放快照上计算路线；仍然零写文件。
- LOG 第一版单文件，轮转/压缩留待后续；`log/**` 仍不进入静态 hash。
- 统一 `map_image` 错误码：新增 `src/image/errors.ts` 与 `IMAGE_*` 错误类型；characters、输入图片、空网格、拼接失败、多 player 等不再落成 `INTERNAL`；`toErrorResult` 识别 `ABORTED`。README 增补错误码表。
- README 的“DSH Web 插件”章节改为面向用户的使用指南（安装/启用、地图根目录、插件配置、`map`/`nav`/`map_image`、DYN/VAR 行为、安全边界）；`package.json` description 与 `plugin/locale` 元数据同步为 BASE+VAR+DYN；`AGENTS.md` 明确插件使用说明统一写根目录 README。

### 2026-11-08

- Security Phase 1：新增 `src/security/`（PathPolicy、SafeFs、limits、audit、approval、config）；插件与 CLI 的 `MapStore` 读写全部经 SafeFs；插件默认 `ask` 并桥接 DSH approval（缺失 fail closed），CLI 使用 `strict` + 关闭审计 + `--allow-read/--allow-write`；`.audit/` 只存审计日志，不参与地图数据与 hash。
- Security Phase 1.5：open-handle 读取 + 重校验 realpath、硬链接拒绝、ffmpeg allowlist（`DSH_MAP_FFMPEG_ROOT`）、`MapStore.listWithStatus()` degraded 审计、audit 文件路径/symlink 校验、JSON 解析错误脱敏。
- Security Phase 1.6：库函数 `ERR_UNSAFE_FS_REQUIRED` 强制 SafeFs；`MapStore.list()` deprecated，生产根失败抛 `MAP_STORE_DEGRADED`；CLI/showcase 全部改用 `listWithStatus()`。
- MapSet Phase A：新增 `src/core/hash/`（canonical/base/geometry/deps/cycle/edge/asset/dyn/mapset）；`geometry_hash` 排除 id/game；内容 hash 排除 dependencies/assets。
- MapSet Phase B/C：新增 `src/map/manifest.ts` / `manifest-store.ts`；`mapforge manifest build|verify` 与 `verify --set`；`set_hash`/`manifest_hash` 分离；环检测抛 `ERR_CYCLIC_DEPENDENCY`；边界只校验物理层。
- 任务收尾协议：`AGENTS.md` 增加显式 `memory add` 四段模板（Request/Outcome/Verification/Next）、工程门禁、文档/提交和脱敏规则；auto-capture 仅作异步兜底。
- 新增 hash profile `dsh-map/hash/2`：content hash 物理删除 `hash/meta/version/name/ext` 及 meta 内 8 个元数据键；confidence/source/author 不再影响内容 hash。
- 新增 `visual_hash` 语义投影（visual.bin terrain + characters），`freeze_hash = content + visual` 复合；`meta.files` 逐文件校验。
- 新增 `mapforge verify` / `mapforge rehash`、`tools/verify-map.mjs`、B-19..B-22、`hash_spec`、每图 README 哈希规范。
- 强制 `coord.calibration`；新增 screen/rmse/矩阵可逆校验；新增 B-02。
- 新增 `calibrate`、`migrate-layout`、`derive`、`finalize` 命令。
- P0：内容 bbox 裁切、origin 归一、固定 64 网格、感知去重、语义地形、tile 尺度证据。
- P1-1/P1-2：全库 chunks 存储 + stride 8；旧根目录层一次性迁移。
- P1-3/P1-4：自动 regions/chokes/routes/distances/region adjacency；配置覆盖优先。
- P1-5：validation.json（B-01..B-26）。
- P1-6/P1-10：每图 README、preview.png、preview.svg。
- P1-7：实体/区域/choke/route audit；meta 增加 tool/timestamps/validation。
- P1-8：coverage 改为 `{canvas, content, walkable}`。
- P1-9：game 稳定 ID；rpg `rpg_maker_vxace_dungeon`，smb1 `super_mario_bros`，rpg_demo `rpg_maker_vxace_demo`。
- 最终地图：rpg_dungeon_2 v11、smb1_1_1 v5、rpg_demo_01 v7；全库 rehash 到 profile 2，validation 0 fail。
- 当前门禁：259 tests、typecheck、build、validate、verify 通过。

### 2026-11-07

- 新增会话重启协议、anysearch 规则、事实与文档规则。
- 新增截图建图管线（stitch/tile-model/characters/visual-format/render/build）和 visual-store。
- 新增 `build-image` CLI、`map_image` 工具。
- rpg_dungeon_2 v2；输出契约改为地图+角色同一存储、唯一图片 `map.characters.png`。

## 15. 更新检查清单

- [ ] PROJECT_OVERVIEW.md 是否更新。
- [ ] 新增/删除文件是否在目录说明中体现。
- [ ] 接口/数据格式是否更新契约。
- [ ] npm test
- [ ] npm run typecheck
- [ ] npm run build
- [ ] 目标地图 `mapforge validate <id>`
- [ ] 视觉地图有 screen + 真实 calibration。
- [ ] B-02 round-trip 通过。
- [ ] chunks/ + stride 8，无旧根目录层。
- [ ] game 稳定 ID、实体 audit 完整。
- [ ] validation.json 0 fail，preview.png/preview.svg/README.md 存在。
