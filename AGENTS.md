# dsh-map 多 Agent 工作协议

目标：建图/校正与运行时查询/导航解耦，允许多个 agent 共享同一地图库，同时避免并发写入损坏 BASE。

## 会话重启协议

- 每次新会话/重启后，先读取 chat memory：
  - 优先使用 opencode-mem 自动注入的 `memory_context`；
  - 信息不足时调用 `memory` 的 search/list 检索当前项目状态。
- 同时读取 `AGENTS.md`、`README.md` 和当前任务状态。
- 开始 build/修改前，先汇报：当前目标、最近成果、未完成事项、已知风险。
- 未确认状态前，不直接开始改文件。

## 外部资料

- 进行大规划、选型或性能优化时，先用 anysearch 搜索相关论文、开源工具和资料。
- 方案中记录检索到的关键结论与取舍，不要只凭经验。
- anysearch 已配置在 `C:\Users\liudl\.config\opencode\opencode.json` 的 `mcp.anysearch`。

## 角色

### map-builder（建图/校正）

- 负责：`src/vision/`、`src/image/`、`maps/<id>/`、`vision.json`、`visual.json`、地图版本。
- 可以运行：
  - `npm run mapforge -- vision <video> --id <id> ... --overrides config/<id>.overrides.json`
  - `npm run mapforge -- build-image --input <dir> --pattern <glob> --id <id>`
  - `npm run mapforge -- validate <id>`
  - `npm run mapforge -- preview <id>`
- 规则：
  - 同一 `map_id` 只能有一个 writer；不要并发运行 `vision`、`build-image` 或 `freeze`。
  - 修改后必须 `validate`，并在交接中写：map_id、version、size、unknown、route 结果。
  - 不直接改真实 DSH profile；开发使用 `DSH_HOME=D:\opencode\MAP\.dsh-dev`。
  - 视觉建图必须同时产出结构化地图（`base.json` + 二进制层）和图片；图片必须由结构化数据渲染，不允许只做截图拼接。

### map-runtime（运行时查询/导航）

- 负责：`map` / `nav` 工具的行为验证、并发、性能、DSH Web 联调。
- 只读：不写 `maps/`、不运行 `vision`、不运行 `freeze`。
- 可以运行：
  - `handleMap` / `handleNav` 的脚本或 DSH Web 会话。
  - `DSH_MAP_ROOT=D:\opencode\MAP\maps` 下的并发查询。
- 交接内容：route/card/near 结果、耗时、并发结果、错误码。

### qa（质量门禁）

- 只读审计，负责 `npm test`、`npm run typecheck`、`npm run build`、代码/文档检查。
- 可以指出问题，但默认不直接修；修复由主 agent 或 map-builder 执行。

## 共享约束

- 地图库根：`D:\opencode\MAP\maps`。
- 默认地图：`smb1_1_1`（SMB1 1-1，draft）。
- 运行时工具只读；建图是离线一次性操作。
- 同一地图单写者；不同地图可并行。
- 所有输出在 `D:\opencode\MAP`；`test-resources` 原文件不改。
- 所有 2D 地图必须有 `coord.calibration`：视觉地图用真实 `affine2d/homography3x3` + `coord.screen` + `rmse`；导入/合成地图用显式 `type:"none"`。
- 视觉/截图建图必须通过 B-02：1000 点 round-trip，max ≤1 tile、p95 ≤0.5 tile。
- 旧地图缺校准先运行 `mapforge calibrate <id>`，不要手改 `base.json` 绕过 hash。
- content hash 固定 profile `dsh-map/hash/2`：哈希前物理删除顶层 `hash/meta/version/name/ext`；meta 内删除 5 个易变键 `status/verified_at/completed_at/completed_by/freeze_hash`，并额外排除 `confidence/source/author`；禁止用 `null` 代替删除。
- `visual_hash` 覆盖 visual.bin 的 terrain/角色语义；`freeze_hash = content + visual`（无 visual 时等于 content）。视觉地图采用方案 A 分层：语义进 freeze，PNG 派生物走 meta.files。旧地图用 `mapforge rehash <id>|--all` 升级。
- 交付前运行 `mapforge verify <id> --files` 或 `node tools/verify-map.mjs maps/<id>`；`meta.files` 必须与实际文件一致。
- 截图建图默认裁掉外圈黑边，`coord.size == visual.grid`，`visual.origin == [0,0]`；不要用截图窗口尺寸当地图尺寸。
- tile 尺度必须记录证据：rpg 截图为 2x 缩放，64 截图像素 = 32 原生像素 = 1 逻辑 tile；不要直接把原生 32px 当成截图网格。
- 二进制层只写 `chunks/<cx>_<cy>/`，固定 64×64、`stride=8`；不再读根目录 `walkable.bin` / `solid.bin` / `terrain.rle`。梯子层写 `ladders.bin`，且梯子格必须同时是 `walkable`（store 与 `validateBase` 双检）。
- `game` 必须是稳定小写 ID；`rpg_dungeon_2` 固定 `rpg_maker_vxace_dungeon`。
- 每个实体/区域/choke/route 必须有 `audit: {source, confidence, version}`。
- 必须生成 regions/chokes/derived routes、`validation.json`（B-01..B-26）、`preview.png`、`preview.svg`、地图级 `README.md`。
- `config/<map_id>.regions.json` 优先级最高；自动 regions 只在没有覆盖时使用。
- 切图固定按全局 64×64 网格，不做单 tile bbox/居中；去重必须用 pHash + 直方图 + 平移容忍 SSIM，并做传递闭包聚类，`dedupAuditPairs` 必须为 0。

### 安全与文件访问

- 所有文件读写必须经 `SafeFs`（`src/security/`）；禁止在业务代码里新增直接 `node:fs` 读写。
- 读取必须走 open-handle + `fstat`/重新 `realpath`；硬链接（`nlink > 1`）拒绝，返回 `FS_HARD_LINK`。
- ffmpeg 只允许 `tools/ffmpeg/` 或 `DSH_MAP_FFMPEG_ROOT` 下的程序；`--ffmpeg` / `DSH_FFMPEG` 越界返回 `FFMPEG_NOT_ALLOWED`，视频 URL 拒绝。
- `.audit/` 只存安全审计日志（`security.jsonl`），永远不是地图数据；不要写入 base/visual，也不要手工编辑。
- 不读取、不输出、不提交凭据/密钥/存档：`.env*`、`.credentials.yaml`、`auth.json`、`*.pem`、`*.key`、`*.sav`、`saves/**`、`.dsh-dev` 下的凭据。
- 显式 CLI 输入才可追加 root；额外 root 只通过 `--allow-read` / `--allow-write` 授权，不要放宽默认策略。
- 库函数（`importFile`、`loadRgb/loadRgba`、`listImages`、`stitchFromImage`、`readFrames`）生产环境必须传 `safeFs`；未传抛 `ERR_UNSAFE_FS_REQUIRED`。测试用 `NODE_ENV=test` 或 `allowUnsafeFallback: true`。
- `MapStore.list()` 已 deprecated；生产根目录失败抛 `MAP_STORE_DEGRADED`，内部调用一律用 `listWithStatus()`。
- MapSet：`src/core/hash/` 提供 base/geometry/deps/effective/edge/seam/asset/dyn；`src/map/manifest.ts` 生成/校验 `mapset.json`。`dependencies/assets` 不进入 base hash，由 deps hash 承担。
- 只对 `kind='map' && mode='effective'` 做环检测，发现环抛 `ERR_CYCLIC_DEPENDENCY`；base/visual 弱依赖允许成环。
- `set_hash` 不含 `files_hash`/version/name/时间戳；`manifest_hash` 覆盖完整 manifest。单 set 写 `maps/mapset.json`，多 set 写 `maps/<set_id>/mapset.json`，不打包。
- 静态/动态边界：`base` / `visual` 禁止出现 player；`base.entities.pois[].kind="player"` 抛 `ERR_PLAYER_IN_BASE`，`visual` 中 player 抛 `ERR_PLAYER_IN_VISUAL`。主角只在 `maps/<id>/dyn/dyn.sqlite`（或兼容 `dyn/state.json`）+ `dyn/player.png`，`base.entities.spawns` 只保留出生点。
- `dyn/**` 不进入 `meta.files` / `files_hash` / MapSet manifest / package；主角移动只改变 `dyn_hash`，不改变 set/manifest。迁移入口：`mapforge dyn migrate <id> --to sqlite` / `dyn export <id> --to json`。
- DYN 默认后端是本地 SQLite（`dyn.sqlite`，WAL、`BEGIN IMMEDIATE`、`busy_timeout=5000`）；`state.json` 只作导入/导出兼容。新写入 `dsh-map/dyn/2`；`dyn/1` 只读兼容，`mapforge dyn upgrade <id>` 才升级。`dyn/2` actor 是事实，必须带合法 `kind/state/conf/ttl/时间戳/version`（缺省按 current/1 处理）。
- DYN 写入必须乐观并发：`expected_rev` + actor `version`；冲突抛 `ERR_DYN_CONFLICT`，禁止静默覆盖。SQLite 冲突同时写 `dyn_conflicts` 表和 `conflict` LOG；TTL 读取只投影不改文件，`mapforge dyn expire` / `dyn sweep` 才落盘。
- `DynWriter` 只做进程内按地图串行；SQLite 后端允许同机多进程用 `BEGIN IMMEDIATE` 竞争写，但禁止网络共享或多机共享 DB。JSON 后端仍是同一 `map_id` 单写者。`dyn sweep` 只持久化状态转换，不重复写入衰减后的 conf；过期/状态变化写 `dyn_expire` / `dyn_write`。
- `dyn-gates` 四道闸必须是纯函数，供未来 Vision Adapter 使用；不得在闸内写文件。
- DYN → VAR 提升只允许显式 `dyn promote`：必须给 `--var` 和 `--when`，检查 BASE/region/derived 保留 ID，写新的 VAR 文件，不自动改 BASE；提升记录 `action_result` LOG。DYN 自动提升/降级规则仍待后续。
- `dyn demote` 只把 actor 置为 `last_known`；真正过期删除由 `dyn sweep` 负责。
- B-23 只检查 static/dyn 边界；B-25 检查 DYN facts；B-26 检查 LOG。`dyn verify` 报 B-23/B-25/B-26。DYN 写入路径仅 `maps/<id>/dyn/`，仍走 SafeFs。
- `dyn archive` 默认只写 `dyn_archive` 快照；只有 `--clear` 才清空活动 `dyn_actor/dyn_meta`。归档不复制 sprite 资产，跨会话归档留待后续。
- 寻路器分工：小图/均一代价用 A* 或 JPS（需允许切角），大图用 HPA*（抽象图必须缓存，不能每次查询重建），动态障碍用 D* Lite，多单位用 CBS（≤8，超限降级优先级规划）或 ORCA 局部避让；Flow Field 只用于共享目标的大群。
- `nav({op:"cross"})` 必须显式给 `from_map` / `to_map`；跨图缓存键要包含所有经过地图的版本；条件不满足返回 `REQUIREMENT` 并列出缺失条件，不得静默改走其他 portal。
- `nav({op:"lane"})` 只在 `lane2d` 车道上求最短路，不退回栅格 A*；车道 waypoint 必须在图内且至少两点。
- 1024×1024 性能以 `npm run bench:nav` 的 HPA p95 为准（默认 20ms）；不得为了让门禁通过而降低测量口径或跳过抽象图缓存。
- `dsh.plugin.json` 必须与 `package.json` 的 name/version 同步，并与 `cordis.patch.yml` 并存；工具面只暴露 `map` / `nav`。
- `WorldSnapshot`（`src/map/world.ts`）= BASE + 可选 VAR + DYN 的只读视图；`map/nav/card/preview` 读快照，不写回 BASE/VAR/DYN。`nav` 省略 `from` 时默认主角，找不到再回退出生点。
- 插件 `apply()` 不得固化外部服务：`approval` 必须懒解析（每次请求 `ctx.get('approval')`），否则 approval 晚挂载会导致所有审批永久 `FS_APPROVAL_UNAVAILABLE`；服务始终缺失时仍 fail closed。
- `visual.json` 使用 `dsh-map/visual/3`，`visual_hash` 使用 `dsh-map/visual-hash/2`，`characters` 仅表示静态 NPC。
- VAR（`src/map/var.ts` / `var-store.ts` / `merge.ts`）：`maps/<id>/var/*.json` 只写差异，不复制 BASE；第一版 scope 仅 `quest|save`。
- VAR 文件通过 SafeFs 写入 `maps/<id>/var/`（与 maps 同 root，允许写）；`.audit/`、凭据和系统文件仍然拒绝。
- VAR 激活按 `priority` 排序，同一 tile/entity/portal/region 冲突抛 `ERR_VAR_CONFLICT`；合并结果是只读快照，禁止写回 BASE。
- `var_set_hash` 用稳定 key 排序的规范化 JSON 计算，不进入 `set_hash` / `manifest_hash` / `files_hash`；`var/**` 不打包。
- LOG（`src/map/log.ts` / `log-store.ts`）：`maps/<id>/log/events.jsonl` 只追加，不改写/删除；事件必须有 `seq/t/type/map_id/source/v`，`seq` 从 1 连续。
- LOG 写入走 SafeFs；`log/**` 不进入 `meta.files` / `files_hash` / MapSet manifest / package。`log append` 发现已有日志损坏时拒绝继续写。
- DYN CLI 写 DYN 后追加 LOG；LOG 失败不回滚 DYN，但必须输出 `E LOG` 并返回非零退出码，不能静默。
- `log verify` / B-26 校验 JSON、schema、payload 必填字段和 seq 连续性；`log replay` 必须在内存中重建快照，只读，不得写 BASE/VAR/DYN；`--context` 只能把 VAR 合并进只读快照，`--from/--to` 只能计算路线；`log metrics` 只读聚合。
- DYN `ERR_DYN_CONFLICT` 必须追加 `conflict` 事件。
- LOG 轮转只允许 `log rotate`：把活动文件整段移入 `log/parts/part-NNNNNN.jsonl` 后清空活动文件；`seq` 跨分段连续，读取端必须按 part 序号 + 活动文件顺序合并。
- LOG 压缩只允许 `log compress`：保留最近 `--keep` 段原文，压缩前写盘并解压逐字节比对，校验通过才删除源文件；编码优先 zstd，运行时无 zstd 时回退 gzip。
- `append` 遇到损坏日志必须拒绝；`rotate` 遇到损坏日志同样拒绝，不允许切分坏数据。
- `log retention` 只允许删除 `log/parts/` 旧分段，活动 `events.jsonl` 永不删除；先按 `--keep-days` 删过期段，再按 `--max-mb` 从最旧段删起并保留 `--min-segments`。
- `log retention` 在删除前必须先调用 `log archive`，把过期分段写入 `log/days/YYYY-MM-DD.jsonl` 与 `log/summaries/YYYY-MM-DD.json` 并校验字节一致；摘要缺失时不得直接删除分段。
- `log archive` 只归档已封口分段，最新 `--keep-parts`（默认 1）个 part 作为写入缓冲保留；`events.jsonl` 不参与归档。日文件与摘要写盘后必须回读校验，再删除源分段。
- `log summaries` 是只读汇总；`summariseMetrics` 的路线成功率只按 `route_result/route_request` 计数，不得推断未记录的结果。
- 归档日文件按「段内最新事件」的 UTC 日期命名，不拆分单段；跨天分段归入较新一天，需在文档中保留这一已知偏差。
- `log privacy` 的 `hash` / `sha256` / `checksum` 字段不是 secret；不要把合法哈希当密钥，也不要把截图路径或长段自由文本写入 LOG payload。
- `log days` 只按 UTC 日期聚合，不写文件；自动按天切分与摘要压缩尚未实现。
- 视角层（`src/view/`）只做 canonical → 屏幕投影，不修改 BASE/VAR/DYN/LOG；查询和路线仍返回 canonical 坐标。
- 视图 id 固定为 `top_down|isometric|hex|side_view|grid_fp|point_click`；默认可由 `coord.type` / `profile.view` 推断，显式 `--view` 优先。
- `RenderFrame` 必须确定性：仅由 BASE/VAR/DYN 快照与显式选项决定，禁止时间戳、随机数、locale 相关排序；图元顺序和坐标舍入必须稳定。
- `mapforge view` 纯只读，只写 stdout；`preview --view` 只允许写 `preview.png` / `preview.svg`（不进 `files_hash`），不得写 BASE/VAR/DYN/LOG。
- Map Card V2 的 `VIEW` 行只描述派生视图元数据；`map({op:"card"})` 的 `view` 只影响该行，不改变查询坐标或任何文件。
- `mapforge viewer` 只写派生 `viewer.html`，必须单文件、无外部资源/网络请求；`viewer.html` 不进 `files_hash`、MapSet manifest 或 package。
- SVG 图元必须带 `data-layer`，供 viewer 做图层开关；新增图层必须同步 viewer 的开关列表。
- 等距为 2:1 菱形，六边形为 flat-top odd-q，侧视使用 `solid` 层，`grid_fp` 用 walkable 反色显示墙，`point_click` 用 region 质心和 `region_adjacency` 画图；新增视图必须补投影/边界/确定性测试。
- 交互判定只在 `src/map/interact.ts`：`mouse|graph` 用点击/目标解析，`raycast` 用 `facing` 逐格命中，`proximity` 用 `range`；不得在 view 层写交互状态。
- B-14 校验第一人称 hotspot 有可走视线，B-15 校验点击式 hotspot 的 id/边界/verb；两者不得退回无条件 skip。
- 寻路只在 `src/nav/`：`astar.ts` 是基准，`hpa.ts` 只做「簇链 + 走廊内 A* 精化」，禁止返回跨墙路径；小图或走廊失败必须回退整图 A*。
- route cache 的 key 必须覆盖 base/VAR/DYN hash、movement、corner cutting、端点和 blocked 层；任何一项变化都要 miss，禁止用版本无关的 key。
- `nav` route 必须报告 `algorithm: astar|hpa` 与 `cache: hit|miss`；新增规划器不得改变 canonical 坐标或写地图文件。
- 同一 `map_id` 单写者规则继续适用；安全策略不放宽并发写约束。

### 视觉建图输出契约

- 地图和角色不分家：角色写入同一份 `base.json` / `visual.json` / `visual.bin`。
- 不再生成独立的 `characters.json` / `characters.png`。
- 一次 build 输出：
  - `base.json`
  - `walkable.bin`
  - `visual.json`
  - `visual.bin`（地形层 + 角色层）
  - `visual.png`（地形 tile + 角色 sprite 的统一 atlas）
  - `map.characters.png`（唯一地图图片：地形 + 角色）
  - `meta.json`
- 只保留 `map.characters.png`；不再生成地形版 `map.png`。
- `map.characters.png` 必须由 `base.json + visual.json + visual.bin + visual.png` 渲染。
- 外圈黑边裁掉，地图内部黑底（void）保留；角色不烘焙进地形 tile。
- `map({op:"build"})` 错误码统一为 `IMAGE_*`：参数形状错误用 `BAD_REQUEST`，SafeFs 错误保留 `FS_*`，取消用 `ABORTED`，未知异常才用 `INTERNAL`；新增用户可见错误必须同时更新 README 错误码表和测试。

### 事实与文档

- 禁止幻觉：结论必须来自实际命令输出、文件内容或可复现验证；不确定时先验证，无法验证时明确标注。
- 每次新增、删除或修改功能/文件/接口/目录结构后，必须同步更新 `PROJECT_OVERVIEW.md`。
- `PROJECT_OVERVIEW.md` 是项目总览与变更记录；`README.md` 是用户使用说明，插件安装、配置、`map` / `nav` 用法统一写在根目录 README 的“DSH Web 插件”章节，不要新增分散的插件说明文件。
- 设计依据写在 `dsh-map-2d-design-v1.md`；插件使用说明不要写进设计文档。

### DSH 插件半侧（易错点）

- **loader 行必须是裸包名 `dsh-map`**。DSH 只对裸包名的 loader 行扫描 `dsh.client`；写成 `dsh-map/plugin` 时主机侧照常启动，但浏览器半侧静默不加载，设置页永远不出现。
- **注册槽位前必须 `ctx.slots.inject(key, …)`**。槽位由 owner factory 的 `children` 表声明，`SlotCore.register` 在未声明时抛 `slot "…" is not declared`；异常发生在 `apply` 内会让整条导航**静默消失**。已踩过一次（`settings.section`），接线逻辑现在独立在 `src/client/wiring.ts`。
- **槽位贡献必须是 React 组件**。DSH 用自己的渲染器 reconcile；组件返回 DOM 节点会在 reconcile 时抛错并被错误边界吞掉，界面**整块空白**。已踩过一次（`settings.section.icon` 返回了 `HTMLElement`）。
- **Remote 命名空间是异步服务**。`ctx.remote.$mount` 只授予端点，`remote.mapAdmin` 由子 fiber 随后提供。正确做法是 `ctx.inject(['remote.mapAdmin'], …)` 再交给页面；不要把条目注册绑在它上面，也不要依赖一次性的手工通知。
- **UI 必须真渲染过一次才算验证**。Host 端点探针、stub-DOM 断言都不能证明界面能显示。`tests/client-render.test.ts` 用真实 `react` + `jsdom` 挂载组件，改 UI 时请连同它一起跑，并考虑用「先破坏再还原」的方式验证它确实会失败。
- **Remote 用 strict 显式注册**：`ctx.typert.register({package, face:'host', schemas, model, invocations})` + `ctx.remote.$mount({package, descriptors})`。不要用 `@Remote` 装饰器——TC39 装饰器语法，esbuild 和 Node 的类型剥离都会拒绝。
- 端点描述符只有一份，放在 `src/host/admin-descriptors.ts`；Host 注册和浏览器 `$mount` 必须共用它，否则端点名/参数顺序/结果 codec 会静默漂移。
- **分区注册不得依赖 Remote**。Remote 是否可用是运行时条件，只能决定页面内容（三态：connecting / failed / ready），不能决定导航条目是否存在。
- 浏览器半侧的字符串一律走 `src/client/locales.ts`；漏 key 会渲染出裸 key（例如导航显示 `nav`）。`tests/client-page.test.ts` 会检查每个用到的 key 在 `zh`/`en` 都存在。
- Gateway 每次派发都会校验 `typertRemote.service === instance`、`serviceKey`、`namespace`；`admin-remote.ts` 自己写绑定，不引入 `TypertRemoteService`。
- 浏览器侧 Remote 方法返回 `RemoteResult<T>`（`{ok,value}` / `{ok,error}`），不是裸值；解包集中在一处（`settings-page.ts` 的 `unwrap`）。
- 设置页是 DOM-only：React 仅作为宿主提供的组件外壳（`useRef` + `useEffect` 挂载 DOM 树），页面本身不建 React 组件树。仓库已引入真实 `react@18.3.1` + `@types/react` 供测试使用，**不要**再手写 React 环境声明（曾因手写 `ReactElement` 与官方类型冲突而删除）。
- 模型下载与画布四点标定不在 G7 范围：不要添加占位模块、禁用按钮或“后期开放”提示。

### 并行 subagent（`.opencode/opencode.jsonc`）

项目定义了 6 个 subagent：`map-nav` / `map-client` / `map-core` / `map-package` / `map-docs` / `map-reviewer`。分派前必须遵守：

- **worker 不能改别人区域的文件**，这是权限强制的，不是约定。派活时只提该区域的任务，否则它会拿到 deny 而白跑一趟。
- **两个共享汇点不属于任何 worker**：`src/index.ts`（barrel 导出）和 `src/map/types.ts`（被 14 个目录引用的类型）。需要改它们时由主 agent 自己做，或先做完再派 worker。
- **worker 不许 `npm run build` / `git commit`**。`lib/` 是单份产物，提交必须由主 agent 统一做，否则并发构建会互相覆盖。
- **跨区接口改动不要拆给两个 worker**。例如改 `Platform` 类型会同时影响 `src/map/types.ts` 与 `src/nav/platform.ts`，这类改动串行做。
- **派 `map-reviewer` 的时机**：所有 worker 回报并合并之后，用它审查整体 diff；它能发现「两个 worker 各自实现了一遍同样的逻辑」这类权限挡不住的语义冲突。

**注意**：这套配置对**独立任务**才有收益。链式改动（schema → nav → tests → 文档）拆给多个 agent，协调成本往往大于收益；这种情况直接串行做。

## 任务收尾协议

每个任务结束前按顺序执行，**不要只依赖 opencode-mem 的 auto-capture**；auto-capture 是异步兜底，可能缺少 Verification/Next。

### 1. 工程验证

代码/配置/数据变更必须运行对应门禁：

```powershell
npm run typecheck
npm test
npm run build
node lib/mapforge.js verify --all
node tools/hash-acceptance.mjs maps/rpg_dungeon_2
```

- 涉及 MapSet/manifest 时再跑：
  `node lib/mapforge.js manifest build` / `manifest verify` / `tools/verify-mapset.mjs --out maps`
- 纯文档变更至少运行 `git diff --check`。
- 记录**实际结果**：测试数、pass/fail、typecheck/build、verify 数量、关键 commit。
- 测试失败或未验证时，不得写“已完成”；把失败写进 `Next`。

### 2. 文档与提交

- 修改功能/接口/目录/流程后，同步更新 `PROJECT_OVERVIEW.md`。
- 提交前确认 `git status` clean；不要提交 `.work/`、`maps/` 产物、`.audit/`、凭据或日志。
- commit message 使用 `feat|fix|test|docs|chore(scope): ...`。

### 3. 显式写 memory

任务完成后调用 `memory add`，不要等自动提取。固定四段，6–8 行：

```text
## Request
<一句话：用户要什么>

## Outcome
<已完成什么；关键文件/接口；commit hash；未完成项明确写“未完成”>

## Verification
<实际命令结果：npm test 198/198、typecheck、build、verify 12/12、acceptance PASS、manifest verify OK>

## Next
<仅当有未完成/风险时写；没有就省略>
```

要求：

- 只写可验证信息：commit、版本、文件路径、测试数、verify/acceptance 结果。
- 不写完整命令输出、逐步调试、临时路径、重复证据、废弃尝试。
- 不把密钥、cookie、auth token、绝对用户目录写进 memory。
- `Outcome` 不要夸大；部分完成写“已完成 X，Y 未完成”。
- 建议 tags：`dsh-map` + 领域标签（`security` / `mapset` / `hash` / `cli` / `vision` / `tests`）。
- 未完成或需要用户决策的任务，`Next` 只写一条最重要的下一步。

## 交接格式

```text
role: map-builder | map-runtime | qa
map: <map_id> v<version>
status: ok | issue
findings:
- ...
next:
- ...
```

## 当前默认命令

```powershell
npm test
npm run typecheck
npm run build

npm run mapforge -- validate smb1_1_1 --out maps
npm run mapforge -- verify smb1_1_1 --out maps
npm run mapforge -- verify --all --out maps
npm run mapforge -- rehash --all --out maps
npm run mapforge -- calibrate --all --dry-run --out maps
npm run mapforge -- calibrate --all --out maps
npm run mapforge -- migrate-layout --all --out maps
npm run mapforge -- derive --all --out maps
npm run mapforge -- finalize --all --out maps
npm run mapforge -- build-image --id rpg_dungeon_2 --stitched samples/rpg-dungeon-2/stitched.png --characters "C1:player:screen:510,447;C2:npc:screen:958,1215" --source-scale 2 --dedup 95 --game rpg_maker_vxace_dungeon --game-name "RPG Maker VX Ace Dungeon" --out maps
$env:DSH_HOME='D:\opencode\MAP\.dsh-dev'
dsh web --no-open
```
