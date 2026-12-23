# Changelog

## 0.3.6 — 2026-12-23

收紧插件 systemPrompt 地图契约，降低模型在工具返回之外脑补路线走法/数值的概率。

### 修复

- **不臆造坐标与数值**：地图契约新增“只引用工具返回的稳定 ID、坐标、距离、代价与步数，不臆造”。
- **不推测路线走法**：路线契约明确“路线只报工具返回的地标/代价/风险/步数，不推测转向、走法或逐格坐标”。
  背景：第三轮真实模型对话中 nav route 返回正确（`S1 -> (9,3) via K1,K2 | 12.0t | 12 steps`），
  但模型自行添加了不存在的“沿地图顶行一直向东走”描述。
- prompt 从 128 字符变为 166 字符（保持 ≤200 预算）；既有约束（调用 map/nav、只引用返回稳定 ID、
  默认静默、不塞整图/截图、截图建图走 map build、角色不烘焙进地形）全部保留；工具返回与注册逻辑未改。
- 说明：提示词收紧只能降低模型脑补概率，无法由单测证明真实模型行为完全改变；发布后真实对话复测为可选观察项。

### 测试

- 1007 tests / 948 pass / 0 fail / 59 skip；新增 1 个测试
  （`tests/plugin.test.ts` 的 `plugin system prompt forbids inventing route geometry and numbers`），
  断言 prompt 关键约束与 ≤200 长度。

## 0.3.5 — 2026-12-22

修复 CLI `preview --view` 示意图产物的小地图 HUD 溢出（后续验证发现的 P3）。

### 修复

- **CLI `preview --view` 不再内嵌 HUD**：`mapforge preview <id> --view <view>` 在 14×18、
  scale 8 的 128×160 小画布上此前绘制 14px 单行 HUD 图例
  （`rpg_dungeon_2 v12 | top_down | 14x18 | scale 8px/tile | dyn 1`），右侧被裁断并遮住
  顶部 K1/S1/C1/K2 标注。`writePreviewArtifacts` 的 `--view` 示意图分支现在传 `hud:false`；
  非 `--view` 的 visual-overlay 分支（896×1152，图例完整）与 `buildRenderFrame` 默认 HUD 不变。

### 测试

- 1006 tests / 947 pass / 0 fail / 59 skip；调整 `preview --view writes a schematic SVG and PNG`
  的 HUD 文本依赖断言，并新增 1 个 14×18 top_down 小画布回归用例（`tests/view-frame.test.ts`）。

## 0.3.4 — 2026-12-21

修复第三轮真实模型对话测试发现的 P1 与一条 P3。

### 修复

- **工具 meta 省略 undefined 的 `name`（P1）**：`map({op:"near"})`、`map({op:"search"})`、
  `nav({op:"nearest"})` 的 `meta.results[]` 此前无条件写 `name: entity.name`；对
  choke/spawn/route/player 等无 name 实体得到值为 `undefined` 的自有属性。`JSON.stringify`
  会静默丢弃，但真实 DSH 宿主的 lossless JSON 快照会拒绝工具结果，返回
  `ToolOutputError` / `INVALID_TOOL_OUTPUT`。现在仅在 `entity.name !== undefined` 时写入
  `name`；无 name 的实体不再有这个自有属性，有 name 的实体（如 C2）不变。
- **`VERB_UNSUPPORTED` 给出支持动词（P3）**：`nav({op:"interact"})` 的该错误文本追加
  `target=<id> supported=<verbs>`（如 `target=C2 supported=look,use`），模型不必逐个小试
  动词；其它 reason 的文案未变。

### 测试

- 1005 tests / 946 pass / 0 fail / 59 skip；新增 1 个无损 JSON 回归用例（含既有 interact
  测试对 supported 文案的断言）；`tests/tool.test.ts` 的 lossless 检查递归验证 meta/text
  不含 undefined 自有属性。

## 0.3.3 — 2026-12-20

修复第二轮真实用户复测发现的 P3 体验问题。

### 修复

- **设置页预览不再内嵌 HUD 图例**：此前 SVG 内绘制 14px 单行图例
  （`rpg_dungeon_2 v12 | top_down | 14x18 | scale 8px/tile | dyn 1`），在 14×18、scale 8
  的 128px 宽预览上溢出右侧并压住顶部 K1/K2 标注。设置页 caption 已显示视图/尺寸/图元，
  详情区域已有地图事实，`MapAdmin.preview` 现在以 `hud: false` 构建帧；primitives 计数
  从 64 变为 62。CLI / viewer / `preview-image.ts` 等其他调用方仍保留 HUD（未改）。

### 测试

- 1004 tests / 945 pass / 0 fail / 59 skip；新增 1 个回归用例
  （`tests/host-admin.test.ts` 的 `admin preview omits the in-SVG HUD that the settings
  caption already shows`）。

## 0.3.2 — 2026-12-19

修复首轮真实用户试用反馈中的文案与说明问题。

### 修复

- **`where` 小数坐标文案**：输入 `4.5,9` 时输出 `AT (4.5,9) cell=(4,9) map=...`，不再把请求
  坐标与吸附格并排显示；整数坐标、实体与路线实体输出不变，meta 不变。
- **安装说明**：README 补注 pnpm 的 `minimumReleaseAge`（默认 24 小时）可能让刚发布的版本
  回退到上一版；需要立即安装时显式指定版本（如 `dsh plugin --profile web add mapforge@0.3.2`）。
- **路线中点语义**：README / TESTING 明确路线中点是合成位置，仅用于展示/`where`/`near`；
  作为 `route`/`reach` 端点时按 floor 落格，落在墙里返回 `NO_PATH` 属预期，路径端点用实际
  实体。不改为吸附最近可走格。

### 测试

- 1002 tests / 943 pass / 0 fail / 59 skip；新增 1 个回归用例。

## 0.3.1 — 2026-12-18

修复 0.3.0 遗留的两个可用性问题：错误提示可直接复制，Theta* 不可用不再静默忽略。

### 修复

- **`Next:` 建议可直接复制**：不可达路线的提示会引用坐标标签如 `to:"(13,0)"`，此前
  `resolve` 把带括号的坐标当作未知实体。现在接受一对成对括号包裹的坐标 `(x,y)`；
  畸形括号与越界坐标仍然拒绝，整数/小数/实体 id 行为不变。
- **缺参数文案准确**：`route` / `reach` 只缺 `to` 时报 `to is required`；只缺 `from`
  （且无 player/spawn 可默认）时报 `from is required (no player/spawn to default from)`；
  两者都缺时才保留原句。
- **`theta:true` 不可用时报告原因**：在 grid4、cost 层、HPA 或 JPS 优先时此前静默忽略。
  现在 meta 带 `theta: { used:false, reason }`（`UNSUPPORTED_MOVEMENT` / `COST_LAYER` /
  `HPA` / `JPS`），成功路由文本末尾追加 ` | theta UNUSED (REASON)`；缓存命中结果与首次
  一致。未传 `theta` 的输出逐字不变。

### 测试

- 1001 tests / 942 pass / 0 fail / 59 skip；新增 4 个回归用例。

## 0.3.0 — 2026-12-15

两项行为变更：路线中点坐标可以被喂回，审计可关闭允许读记录。

### 新增与变更

- **半格坐标可喂回（C-lite）**：`where` 对路线返回端点中点（如 `(4.5,9)`），此前把它传给
  `near`/`route` 会得到 `OUT_OF_BOUNDS`。现在 grid 图上按 `Math.floor` 吸附到包含该点的格子；
  越界小数（如 `14.5,1`、`-0.5,1`）仍然拒绝。整数坐标与实体 id 的行为不变。
  - `where` 的 `meta` 对路线实体新增 `synthetic: true`（text 格式不变）。
- **`security.audit.read` 开关**：默认 `true`；设为 `false` 时不记录允许的
  `read`/`stat`/`list` 事件。`deny`、`degrade` 与写操作仍始终记录。
  用于降低单次设置页访问约 104 行 / 20 KB 的审计量，同时保留安全事件。

### 测试

- 997 tests / 938 pass / 0 fail / 59 skip；新增 4 个回归用例。

> 兼容性：小数坐标从「报错」变为「吸附到格」，属行为变化；版本号按 minor 递增。

## 0.2.6 — 2026-12-15

修复 0.2.5 遗留的 1 个 P1 与 4 个 P2。

### 修复

- **`interact` 把存在的不可交互 id 换成最近实体（P1）**：`target:"K3"`（存在的 choke）
  会被替换成最近的 spawn `S1`；裸坐标也会吸附到任意远的实体。现在：命名 id 不在
  可交互分组内时返回 `TARGET_NOT_INTERACTABLE`；裸坐标只在 1.5 格内吸附，否则
  `NO_TARGET`。
- **读失败被报成 JSON 损坏（P2）**：`verify`、`readManifest`、`visual.json`、
  `migrateLayout` 四处 catch-all 把权限/占用错误报成 `MAP_INVALID` / `VISUAL_INVALID`。
  现在只有 `SyntaxError` 才这样报，其余原样上抛。
- **包内 store 写 token 记录（P2）**：`log/tokens.jsonl` 仍写进 `node_modules`。
  现在包内 store 拒绝写入（`ok:false, reason:"package store is read-only"`）。
- **设置页 token 统计恒为 0（P2）**：相对路径按进程 cwd 解析。现在改用
  `store.dirFor(mapId)` 的绝对路径；包内 store 按设计为 0。
- **幽灵目录让整库 DEGRADED（P2）**：只有 `log/` 没有 `base.json` 的旧目录仍使
  `list` degraded。现在列为 `ignored`，`verify --all` 打印 `IGNORED <id>` 且不失败。

### 依赖变化

- `fast-xml-parser` `^4.5.0` → `^5.12.1`。0.2.5 发布的是 v4；它是外部依赖，
  本次发布后才生效。v5 新增传递依赖 `@nodable/entities`。

### 测试

- 993 tests / 934 pass / 0 fail / 59 skip。新增 7 个回归用例，其中 interact 用例
  构造了「存在但不可交互」的 choke。

## 0.2.5 — 2026-12-09

- **审计日志写入包内（P1）**：`security.audit.file` 默认被强制放在 store root 内。
  当 store 是 npm/pnpm 安装的包（`node_modules/.../maps`）时，每次只读查询都会在
  包里写 `.audit/security.jsonl`，违反只读承诺、污染包目录，并可能影响内容寻址存储。
  现在：包内 store 的审计改写到 `$DSH_HOME/dsh-map/audit/<store-hash>.jsonl`；
  显式配置的 `security.audit.file` 仍须位于 store root 内。
- `card` 的 view 报错补齐 `grid_fp` / `point_click`。
- 测试说明书同步版本号与 token 记账、审计位置的表述。

## 0.2.4 — 2026-12-09

- **pnpm 安装后地图不可读（P0）**：pnpm 用硬链接落盘（nlink > 1），`SafeFs` 一刀切
  拒绝，导致 `map({op:"list"})` 返回 FS_HARD_LINK、设置页列表为空。
  现在读路径允许硬链接、写路径仍拒绝。
- **假诊断（P0）**：读取失败（权限/硬链接）被包装成 `MAP_INVALID: base.json is not
  valid JSON`，把底层错误藏了起来。只有 `SyntaxError` 才报 MAP_INVALID。
- **拼错 map_id 污染地图库（P1）**：token 记账回退使用入参 id，拼错即创建
  `<typo>/log/tokens.jsonl`，之后 `list` 永久 DEGRADED。只读查询不再写盘。
- **interact 静默换目标（P1）**：指定 target 找不到时回退到"最近实体"，看起来像成功。
  现在返回 TARGET_UNKNOWN。
- 设置页显示真实版本（构建时从 package.json 注入）；CLI 支持 `DSH_MAP_ROOT`。
- 测试者说明书按实测修正 6 处误报，并补充 pnpm `minimumReleaseAge` 说明。

## 0.2.3 — 2026-12-08

修复 0.2.2 中设置页预览完全不可用的问题。

- **预览不可用**：客户端调用 `mapAdmin/preview` 只传了 `mapId`，而 Typert 按位置参数
  个数校验，descriptor 声明了两个参数，调用在发出前就被拒绝：
  `client api: mapAdmin/preview expected 2 argument(s), got 1`。
  表现为设置页「地图」详情里只有一行红字、没有预览图。
- 修复方式：客户端显式传 `view` 的 `undefined`，保留未来指定视图的能力；
  descriptor 契约不变。
- 新增契约测试：从源码读取每个 `requireRemote().<method>(...)` 调用，断言传入
  参数个数不少于该 method 的 descriptor 声明数。类型层面的 `view?: string`
  掩盖了这个不一致，所以只能在调用点检查。
- `card` 有相同的契约形态（第二个参数可选），当前客户端未调用；测试已覆盖。

## 0.2.2 — 2026-12-07

首个发布到 npm 的版本。包名从 `dsh-map` 改为 `mapforge`：npm 以
「Package name too similar to existing package is-map」拒绝了旧名，而该判定
把名字拆成 `dsh` + `map` 两个已发布包，连字符与后缀变体同样会被拒。

- **插件身份不变**：DSH 插件 id、设置页 section、工具名、`dsh-map/*` 协议标识、
  `~/.dsh/dsh-map` 地图根目录全部保持原样；已冻结的 `rpg_dungeon_2` 不受影响。
- 包内随附 `maps/rpg_dungeon_2`（19 个文件，约 702 KB），安装后即有可用地图。
- peer 范围 `@deepseek-ai/dsh-tools >=0.2.2-rc.1 <0.3.0`，DSH 0.2.2-rc.5 可直接加载。

## 0.2.1 — 2026-12-06

兼容性与分发修复。0.2.0 的代码行为不变，但用户第一次安装就能用上地图。

- **peer 放宽**：`@deepseek-ai/dsh-tools` 从精确 `0.2.2-rc.1` 改为
  `>=0.2.2-rc.1 <0.3.0`。此前 DSH 0.2.2-rc.5 会以
  `Plugin dsh-map@0.2.0 is incompatible with dsh 0.2.2-rc.5: requirements
  {"@deepseek-ai/dsh-tools":"0.2.2-rc.1"}` 跳过插件，设置页不出现「地图」。
  rc.5 下实测 Tier 1 7/7、Tier 2 2/2，库测试 977 / 918 / 0 / 59。
- **npm 包内置示例地图**：`maps/rpg_dungeon_2` 随包发布（19 个文件，
  约 702 KB），打包从 18 files 增至 37 files。`npm install dsh-map` 后
  无需 clone 仓库即可看到一张已冻结的 completed 地图。
- 分辨率解析顺序不变；`DSH_MAP_ROOT` 仍优先于包内地图。

未包含：P1-7（B-09 读存储矩阵）、P1-2/P1-3（ID 迁移）、`ctx.settings`。

## 0.2.0 — 2026-11-29

首个公开版本。安全加固的 11 个阶段与发布整理一起进入本版本。

- 路径策略、`SafeFs`、资源上限与审计核心。
- `MapStore` 的文件访问统一走 `SafeFs`。
- `.audit` 从地图库摘要和校验器中排除。
- map / image / vision / CLI / plugin 的 IO 统一走 `SafeFs`。
- 根路径规范化、限额、审计作用域与工具审批。
- 审计上下文传播与审计文件解析加固。
- ffmpeg allowlist、硬链接拒绝、打开句柄读取。
- 打开后校验文件身份，关闭 TOCTOU 窗口。
- 库层强制 `SafeFs`，弃用静默 `MapStore.list()`。
- fsync 原子写；不再误拒名为 `save*` 的源文件。
- `appendFile` 在已校验的句柄上 fsync，每次追加一次。

发布相关：

- Apache-2.0，版权 2026 刘东岭。
- 只发布 `maps/rpg_dungeon_2`；摘要测试改为 `PUBLISHED_MAPS` 显式集合。
- `engines.node` 提升到 `>=24.0.0`（`--test-global-setup`）。
- 全部历史重写，移除 `test-resources/` 中的第三方游戏截图；旧 commit id 不再存在。
