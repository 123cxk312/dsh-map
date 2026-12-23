# 验证记录

这个项目经过三轮独立测试：由没有项目上下文的测试者按 `TESTER-BRIEF-2026-12-08.md`
操作真实 DSH，报告写入仓库根（未跟踪）。本文只汇总结论与可复现的证据，不复制原始报告。

## 当前状态

| 项 | 值 |
|---|---|
| 已发布 | `mapforge@0.3.6`（latest，带 SLSA provenance；tag `v0.3.6` = `44ad7b0`） |
| 工作树 | `44ad7b0`（v0.3.6 release commit；其上仅有文档回填提交） |
| 插件 id | `dsh-map`（与包名不同，见 README） |
| 测试 | `npm test` 1007 tests / 948 pass / 0 fail / 59 skip |
| CI | windows-latest + ubuntu-latest |
| 发布 | GitHub Actions + OIDC trusted publishing，无长期 token |
| 冻结地图 | `rpg_dungeon_2` v12，`status=completed`，freeze `sha256:e2e57699…` |

> 安装提示：pnpm 12 的 `minimumReleaseAge` 默认 24 小时，刚发布的版本可能被回退到上一版；
> 需要立即安装请显式指定版本（如 `dsh plugin --profile web add mapforge@0.3.6`）。

## 测试基线

| 时点 | `npm test` |
|---|---|
| 第 1 轮（0.2.3） | 978 tests / 919 pass / 0 fail / 59 skip |
| 0.2.6 | 993 tests / 934 pass / 0 fail / 59 skip |
| 0.3.0 | 997 tests / 938 pass / 0 fail / 59 skip |
| 0.3.1 | 1001 tests / 942 pass / 0 fail / 59 skip |
| 0.3.2 | 1002 tests / 943 pass / 0 fail / 59 skip |
| 936b7b8 | 1003 tests / 944 pass / 0 fail / 59 skip |
| 0.3.3 | 1004 tests / 945 pass / 0 fail / 59 skip |
| 0.3.4 | 1005 tests / 946 pass / 0 fail / 59 skip |
| 0.3.5 | 1006 tests / 947 pass / 0 fail / 59 skip |
| 当前（0.3.6） | 1007 tests / 948 pass / 0 fail / 59 skip |

增加的用例来自后续修复的回归测试：硬链接读写分权、非 SyntaxError 透传、
token 记账的未知 id 拒绝、interact 的 `TARGET_UNKNOWN` 与 `TARGET_NOT_INTERACTABLE`、
审计位置、ignored 目录、token rollup 绝对路径；0.3.1 起还包括括号坐标可复制、
缺参数文案、theta 不可用报告；0.3.2 起还包括 where 小数坐标的 cell= 文案。
0.3.2 后新增 1 个插件配置审计开关端到端测试。0.3.3 起新增设置页预览 HUD 回归测试。
0.3.4 起新增工具 meta 无损 JSON 回归测试。0.3.5 起新增 CLI preview --view HUD 回归测试。
0.3.6 起新增 system prompt 契约回归测试。59 个 skip 是
采集帧不随仓库发布导致的预期跳过。

严重度沿用测试说明书的定义：

| 级别 | 含义 |
|---|---|
| P0 | 插件装不上、加载失败、核心功能完全不可用 |
| P1 | 功能可用但结果错误、数据不一致、崩溃 |
| P2 | 报错信息不清、边缘用例失败、体验问题 |
| P3 | 文档与实现不符、建议改进 |

## 为什么单元测试没有发现

- 单测在临时目录里复制地图，落盘是普通文件（`nlink=1`）；pnpm 的硬链接只出现在真实安装。
- 审计在 `createDefaultSafeFs` 中默认关闭，单测路径不会写 `.audit`；只有真实 DSH 走
  `createSafeFs` 并开启审计。
- 设置页与真实 store 的路径解析（包内 `../maps`、`DSH_HOME` 回退）只有在装成包之后才成立。

这三轮的价值就在于此：它们跑的是发布产物与真实宿主，而不是源码加临时目录。

## 回归测试的规则

从下面两个实例提炼，写进任何一次修复的验收清单：

- **每个修复必须附原始 repro 的输入**，不能只测简化后的等价构造。
  - pnpm：必须用真实 `pnpm add`。`npm install` 通过不代表 pnpm 通过——两者 `nlink` 不同，
    硬链接分支根本不会走到。
  - interact：必须用「存在但不可交互」的 id（如 choke `K3`）。用「不存在的 id」会走
    `UNKNOWN_ID` 分支，恰好绕过被修复的那条路径。
- **修复提交里如果引用了具体输入**（例如 `target:"K3"`），测试就必须覆盖该输入。
- **「测试通过」不等于「问题消失」**：验收时先跑原始 repro，再看测试是否覆盖它。

## 三轮测试

三轮使用的环境并不相同，结论也因此覆盖了不同的安装路径：

| 轮次 | 日期 | 被测版本 | 安装方式 | nlink | 设置页验证方式 |
|---|---|---|---|---|---|
| 1 | 2026-12-08 | 0.2.3 | pnpm（主）/ npm（对照） | 7 / 1 | HTTP 产物 + Node 侧 `mapAdmin`，未开浏览器 |
| 2 | 2026-12-08 | 0.2.4 | pnpm（主）/ npm（对照） | 9 / 1 | 真实浏览器（headless Chrome） |
| 3 | 2026-12-09 | 0.2.5 | `dsh plugin add mapforge@0.2.5`（pnpm） | 11 | 真实浏览器（headless Chrome） |

### 第 1 轮 — 0.2.3

| ID | 问题 | 修复版本 |
|---|---|---|
| P0 | pnpm 用硬链接落盘（实测 nlink=7；0.2.2 为 8），`SafeFs` 拒绝一切 nlink>1，包内地图全不可读：`list` 返回 `FS_HARD_LINK`，设置页列表为空 | 0.2.4 |
| P1 | 拼错 `map_id` 会创建 `<typo>/log/tokens.jsonl`（98 B），此后 `list` 变成 `MAPS 1 DEGRADED`，`verify --all` exit 1 | 0.2.4 |
| P1 | `interact` 在指定 target 不存在时静默返回最近实体（`target:"K3"` 得到 `S1`），看起来像成功 | 0.2.4 |
| P1 | 读取失败被包装成 `MAP_INVALID: base.json is not valid JSON`，把硬链接/权限原因藏起来 | 0.2.4 |
| P2 | 设置页版本号恒为 `0.2.0`（硬编码默认值） | 0.2.4 |

同一轮还确认了一批正向能力：`card` 六个视图、`C1→C2` 与反向同为 `23.0t / 23 steps`、
VAR 覆盖（`S1 → 5,3` 无上下文 `NO_PATH`，带 `{quests:{Q12:"done"}}` 后 4 步可达）、
路径穿越拒绝、配置校验 7/7、打包 37 files。这些没有变成修复项，但构成了后续轮次的基线。

### 第 2 轮 — 0.2.4（复测）

- P0 与三项 P1 全部确认修复：pnpm（nlink=9）与 npm（nlink=1）的
  `list` / `load` 输出逐字相同。
- 设置页版本显示为 `0.2.4`，第 1 轮的 P2 同步修复。
- 真实浏览器下确认地图列表、详情与预览：caption 三项为 `top_down`、`128×160`、`64`，
  `.dsh-map-preview svg` = 1，`POST /api/mapAdmin/preview` 返回 200。
- 发现新 P1：仅打开设置页就向包内写 `.audit/security.jsonl`（20068 字节）。

### 第 3 轮 — 0.2.5（定向复测）

- 包内 `.audit` = **False**，包内文件数 = **19**。
- 外部审计写入 `$DSH_HOME/dsh-map/audit/<sha256(storePath)[:12]>.jsonl`，
  实测文件名 `ce9fe900eac2.jsonl`（104 行 / 20068 字节），可由 store 路径复算。
- 普通（非 `node_modules`）store 仍写 `.audit/security.jsonl`
  （实测 81 行 / 15569 字节），兼容行为保留。
- 回归全部通过：
  - pnpm 硬链接读取（nlink=11）→ `LOADED rpg_dungeon_2 completed`、`LIST maps=1 degraded=false`；
  - 拼错 `map_id` → `E MAP_NOT_FOUND`，`list` 前后 `identical=true`，目录未创建；
  - `interact` 未知 target → `E TARGET_UNKNOWN`，真实 `S1` 仍正常命中；
  - 预览 caption 三项 + SVG 渲染，无 arity 错误。
- 结论：**未发现 P0 / P1 / P2**。

> **后续更正（2026-12-14）**：第 3 轮的 interact 用例只覆盖了「不存在的 id」，
> 没有覆盖「存在但不可交互的 id」。复核发现 `target:"K3"` 仍返回 `S1`，属 P1。
> 该问题在 0.2.6 中修复（`ecf8f1f`，已随 `v0.2.6` 发布），并补了包含真实 choke 的回归测试。
> 上面的原结论保留，作为「当时实际测了什么」的记录。

### 覆盖范围

| 面 | 第 1 轮 | 第 2 轮 | 第 3 轮 |
|---|---|---|---|
| `map` / `nav` 全部 op | 是 | 抽查 | 抽查 |
| 负向用例与路径穿越 | 是 | 是 | 是 |
| npm 安装读取 | 是 | 是 | 对照 |
| pnpm 硬链接读取 | 失败（P0） | 是 | 是 |
| 设置页列表 / 详情 / 预览 | 后端方法 | 浏览器 | 浏览器 |
| 包内审计隔离 | 未覆盖 | 失败（P1） | 是 |
| 普通 store 审计 | 未覆盖 | 未覆盖 | 是 |
| 性能（14×18） | 是 | 是 | 未重复 |

## 真实用户试用与 0.3.2 后验证

### 首轮真实用户试用（2026-12-18，0.3.1）

- 环境：Windows / Node 24.18.1 / DSH 0.2.2-rc.1 / pnpm 12.18.0；隔离 DSH_HOME。
- 结论：无 P0/P1。两条 P2：默认 `dsh plugin --profile web add mapforge` 因 pnpm
  `minimumReleaseAge` 回退到 0.3.0（README 已补显式版本说明）；`where` 小数坐标输出两套坐标
  且路线中点喂给 `route` 返回 `NO_PATH`（0.3.2 改为 `cell=` 文案并在 README/TESTING 明确
  中点为合成位置、落墙 `NO_PATH` 为预期，路径端点用实际实体）。P3：真实浏览器与模型对话
  未验证。原始反馈为未跟踪记录。

### 0.3.2 后补充验证（2026-12-19，未发布）

- 插件配置审计路径：`tests/plugin.test.ts` 新增
  `plugin config security.audit.read: false silences allowed reads end to end`；
  `security.audit:{enabled:true,read:false}` 时允许的 read/stat/list 审计为 0
  （token 记账的 write allow 保留）；默认未传 `read` 时记录 14 条允许的 read/stat/list；
  全量 `npm test` 1003 / 944 pass / 0 fail / 59 skip。
- 真实浏览器冒烟：Chrome 160 headless + 本机 CDP（未新增依赖），隔离 DSH_HOME 安装
  `mapforge@0.3.2`；设置 →「地图」section 正常渲染，默认 lite 有「概览」「地图」标签，
  地图页列出 `rpg_dungeon_2` 并可看 SVG 预览（128×160，65 个图元；0.3.2 时观测，
  0.3.3 起设置页预览无内嵌 HUD）；`mapforge/client.js`
  与 `/api/mapAdmin/{overview,maps,detail,preview}` 均 200，Console 0 未捕获错误。
  证据见未跟踪 `BROWSER-SMOKE-2026-12-19.md`。
- 仍未验证：真实模型对话中主动调用 `map`/`nav`、有头 Chrome 与其它浏览器、非隔离
  `~/.dsh` 安装、Linux/macOS 真实宿主、设置页高级模式/刷新等交互。

### 第二轮真实用户复测（2026-12-20，0.3.2）

- 隔离 DSH_HOME 显式安装 0.3.2；清单 1–5 全部通过（设置页、详情与 SVG 预览、
  map/nav 工具路径、interact/VAR/theta 回归）；Console 0 错误、失败请求 0。
- 发现 P3：预览 SVG 顶部 14px 单行 HUD 图例在 128px 宽画布上被截断并压住
  顶部 K1/K2 标注；已在 0.3.3 修复（设置页预览不再内嵌 HUD，primitives 64→62，
  tests/host-admin.test.ts 回归用例）。
- 0.3.3 浏览器复核（2026-12-20，npm 已发布 0.3.3）：预览 SVG 无 HUD、无
  `scale 8px/tile` 图例，caption 图元 62，R1/K1/K2/S1/C2 标签可见，Console 0 错误；
  证据见未跟踪 `BROWSER-SMOKE-2026-12-20.md`。
- 仍未验证：真实模型对话中模型主动调用 map/nav（隔离环境无模型凭据）、有头 Chrome
  与其它浏览器、非隔离 ~/.dsh、Linux/macOS。

### 第三轮真实模型对话（2026-12-21，0.3.3）

- 环境：Windows / Node 24.18.1 / DSH 0.2.2-rc.1 / mapforge 0.3.3；隔离 DSH_HOME 的
  headless profile；真实模型对话（凭据经环境变量提供，未读取 ~/.dsh/.credentials.yaml）；
  问题中未点名 map/nav。
- 结果：4 轮 23 次工具调用，模型自主调用 map/nav（status/list/card/where/route/interact）；
  第 1–3 问得到可用回答。原始报告见未跟踪 TEST-REPORT-2026-12-21.md。
- 发现 P1：map near / map search 对含无 name 实体的结果产生 name: undefined，被 DSH
  lossless JSON 快照拒绝为 INVALID_TOOL_OUTPUT（累计 9 次失败）；根因是
  src/tool/map.ts near/search 无条件写 name: entity.name（另有 nav nearest 同类第三处）。
  已在 0.3.4 修复（3 处条件写入 + 无损 JSON 回归测试）。
- 发现 P3：VERB_UNSUPPORTED 未列支持动词（模型试错 talk）；0.3.4 文案追加 target/supported。
  另：模型在第 2 问自行推断「沿顶行一直向东」与实际路径不符，属模型解释，工具返回正确。
- 0.3.4 真实 headless 对话复测：通过——4 问 11 次工具调用、0 错误，map near（C1 r=8、
  C2 r=4）/ map search（K、C2）/ nav nearest（C1）均正常返回，无 INVALID_TOOL_OUTPUT；
  interact talk 文案含 `target=C2 supported=look,use`；证据见未跟踪
  TEST-REPORT-2026-12-21-RETEST.md。

### 第四轮：日常环境与真实模型对话（2026-12-22，0.3.4）

- 环境：Windows 11 / Node 24.18.1 / pnpm 12.18.0 / DSH 0.2.2-rc.1；日常默认
  `~/.dsh` 的 web profile 显式安装 `mapforge@0.3.4`（无 minimumReleaseAge 回退）；
  浏览器 Chrome 160 headless + CDP；真实模型对话在隔离 DSH_HOME 的 headless profile
  （凭据经环境变量提供，未读取 `~/.dsh/.credentials.yaml`），问题未点名 map/nav。
- 日常 `~/.dsh` 设置页全部通过：设置 →「地图」概览显示插件版本 0.3.4、地图数 1、
  实体数 2、DYN actors 1；地图页列出 `rpg_dungeon_2` v12 completed 14×18，详情含
  content/freeze hash 与校验 pass=14 fail=0；预览 SVG 128×160、caption 图元 62、
  无 `data-layer="hud"` / `scale 8px/tile`、无遮挡；刷新后 detail 200。
- 高级模式：概览 / 地图 / 导入 / 冲突 / 回滚 / 诊断 标签全部可打开；导入表单渲染无报错
  （未提交写入）；回滚版本确认面板可取消、不写入；诊断 selfcheck ok 且可重新运行；
  Console 0 异常、0 非 200，client.js 与 mapAdmin 200。
- 日常包内 store：`~/.dsh/profiles/web/node_modules/mapforge/maps` 仍 19 文件、无
  `.audit`、无 `log/tokens.jsonl`（审计写到 `~/.dsh/dsh-map/audit/`）；base.json nlink=24 可读。
- 真实模型对话（0.3.4，隔离 headless，5 问 8 次调用、0 错误）：`map near`（C1 r=8、
  C2 r=4）、`map search`（K、C2）、`nav nearest`、`nav route`、`nav interact` 均正常；
  无 `INVALID_TOOL_OUTPUT` / `ToolOutputError` / lossless JSON 错误；`VERB_UNSUPPORTED`
  文本含 `target=C2 supported=look,use`；模型自主调用并正确转述。
- 结论：0.3.3 三项遗留（near/search/nearest 的 INVALID_TOOL_OUTPUT、VERB_UNSUPPORTED
  缺支持动词、预览 HUD 遮挡）在 0.3.4 真实日常环境与真实对话中均确认修复；无新 P0–P2。
  原始报告见未跟踪 `TEST-REPORT-2026-12-22.md`；反馈登记 `USER-FEEDBACK-2026-12-18.md` #4。
- 备注：日常 profile 安装前已有旧 `dsh-map: link:D:/opencode/MAP`，add mapforge 后同时存在
  两个依赖/bundle（`--dump-config` 有两条 `id: dsh-map`）；运行时正常并使用新包 maps，
  非 0.3.4 缺陷，建议之后清理旧 link（安装前备份在
  `%TEMP%\opencode\mf-daily-034-backup`）。
- 跨平台：仅 Windows 实测；macOS / Linux 仍未验证。

### 第五轮：Linux 容器跨平台验证（2026-12-22，0.3.4）

- 环境：Windows 11 宿主上的 Docker Desktop Linux 容器（Ubuntu 26.04.1 LTS x86_64，
  WSL2 内核，root 用户）；`DSH_HOME=/root/.dsh`，空工作目录 `/root/mf-work`，未设
  `DSH_MAP_ROOT`；Node 24.18.1 / npm 11.16.0 / pnpm 12.18.0 / DSH 0.2.2-rc.1 /
  mapforge 0.3.4（显式安装）；容器内 npm/pnpm 使用 npmmirror 仅作下载镜像，版本以
  registry 为准；浏览器为 Windows 宿主 Chrome 160 通过端口映射访问容器 DSH Web。
- 安装：`dsh plugin --profile web add mapforge@0.3.4` 解析 0.3.4，无回退；全新
  DSH_HOME 不带版本时因 0.3.4 发布不足 24h 回退 0.3.3（符合 README 说明）；
  pnpm 硬链接 `base.json nlink=2` 可读。
- 设置页（Windows 宿主 Chrome 经端口映射）：概览 0.3.4 / 地图目录
  `/root/.dsh/profiles/web/node_modules/mapforge/maps` / 地图数 1 / 实体 2 /
  DYN actors 1；详情 v12 completed 14×18、content/freeze hash、校验 pass=14 fail=0；
  预览 SVG 128×160、caption 图元 62、无 `data-layer="hud"` / `scale 8px/tile`；
  高级模式概览/地图/导入/冲突/回滚/诊断全部可打开，回滚确认面板可取消不写入，
  诊断 selfcheck ok 可重跑，刷新 detail 200；Console 0 异常、Console/Log error 0、
  非 200 响应 0。
- Linux 真实模型对话：容器内隔离 `DSH_HOME=/root/.dsh-hl` 的 headless profile，
  5 问 5 次调用、0 错误，问题未点名 map/nav；`map near`、`nav nearest`、`nav route`、
  `map search`、`nav interact` 均正常；无 `INVALID_TOOL_OUTPUT` / `ToolOutputError`；
  `VERB_UNSUPPORTED` 文本含 `target=C2 supported=look,use`；模型自主调用并正确转述。
- 包内 store：`maps` 19 文件、无 `.audit`、无 `rpg_dungeon_2/log/tokens.jsonl`；
  审计写到 `/root/.dsh/dsh-map/audit/`；stderr 有预期的
  `[dsh-map] token record skipped: package store is read-only`。
- 结论：Linux 服务端/DSH/插件/真实模型对话验证通过，未发现新 P0–P3；原始报告见未跟踪
  `TEST-REPORT-2026-12-22-LINUX.md`；反馈登记 `USER-FEEDBACK-2026-12-18.md` #5。
- 范围限制：不是裸金属 Linux 桌面也不是 macOS；浏览器为 Windows 宿主 Chrome 160，
  非 Linux 本机浏览器；未测 macOS、非 root 权限/AppArmor/SELinux、字体/输入法、
  DSH 0.2.2-rc.5。

### 第五轮后：CLI preview HUD 修复（2026-12-22，0.3.5）

- 来源：未跟踪验证报告 `CLI-PREVIEW-HUD-2026-12-22.md`。`mapforge preview
  rpg_dungeon_2 --view top_down --scale 8` 生成的 128×160 `preview.svg` 含
  `data-layer="hud"` 的 14px 单行图例，右侧被裁断并覆盖顶部 K1/S1/C1/K2；根因为
  `src/map/preview-image.ts` 的 `options.view` 分支未传 `hud:false`。非 `--view` 的
  visual-overlay 896×1152 图例完整无问题。
- 0.3.5 修复：`--view` 分支传入 `hud:false`；临时副本复测 preview.svg 6992 B、
  128×160、无 HUD/也无 `scale 8px/tile`，terrain/labels/route 层与 14 个文本标签仍在；
  PNG 128×160；非 `--view` 产物与修复前 SHA-256 一致；默认 `buildRenderFrame` 仍画 HUD。
- 回归测试：`tests/view-frame.test.ts` 调整既有 preview --view 断言并新增 1 个
  14×18 top_down 小画布用例；全量 1006 / 947 / 0 / 59。
- 结论：CLI preview --view 小图 HUD 与设置页 0.3.3 同类 P3 已修复；非 --view 与默认
  HUD 未改动。

### 0.3.6：地图契约 prompt 收紧（2026-12-23）

- 背景：第三轮真实模型对话（0.3.3）nav route 返回正确，但模型补充了工具结果之外的错误走法
  “沿地图顶行一直向东”。
- 修复：`src/plugin.ts` 的 systemPrompt 地图契约收紧为 166 字符（原 128，≤200 预算）：
  只引用工具返回的稳定 ID/坐标/距离/代价/步数，不臆造；路线只报工具返回的地标/代价/风险/步数，
  不推测转向、走法或逐格坐标。既有约束与工具行为未改。
- 回归测试：`tests/plugin.test.ts` 新增 system prompt 关键词与长度断言；全量 1007 / 948 / 0 / 59。
- 真实对话观察（0.3.6，隔离 headless，问题「从 S1 到 9,3 怎么走？」未点名工具）：5 次工具调用
  0 错误，nav route 返回 `R S1 -> (9,3) via K1,K2 | 12.0t | 12 steps`；最终回答仅列出
  S1 → K1 → K2、12.0t/12 步与 K2 宽 3 格，未补充“沿顶行/一直向东”等走法，并注明风险值未返回；
  单次观察，非硬保证。证据见未跟踪 `TEST-REPORT-2026-12-23-036.md`。

## 如何复现这些验证

最小读取路径（npm 或 pnpm 安装后，在消费者项目根执行）：

```powershell
npm install mapforge@0.3.6
# 或： pnpm add mapforge@0.3.6 --config.minimumReleaseAge=0

node --input-type=module -e "
const { MapStore, createDefaultSafeFs } = await import('mapforge/library');
const root = 'node_modules/mapforge/maps';
const store = new MapStore(root, { safeFs: createDefaultSafeFs(root) });
const listed = await store.listWithStatus();
console.log('maps=' + listed.maps.length + ' degraded=' + listed.degraded);
const loaded = await store.load('rpg_dungeon_2');
console.log(loaded.base.id + ' v' + loaded.base.version + ' ' + loaded.base.meta.status);
"
```

预期的两行输出：

```text
maps=1 degraded=false
rpg_dungeon_2 v12 completed
```

仓库内的冻结校验：

```powershell
node lib/mapforge.js verify rpg_dungeon_2 --field freeze --out maps --json
node lib/mapforge.js verify --all --out maps
```

审计文件名可独立复算（第 3 轮的修复点）：

```powershell
node --input-type=module -e "
import { createHash } from 'node:crypto';
const store = 'C:/Users/<you>/AppData/Local/Temp/.../profiles/web/node_modules/mapforge/maps';
console.log(createHash('sha256').update(store).digest('hex').slice(0, 12));
"
```

设置页与真实 DSH 的完整流程见 `TESTER-BRIEF-2026-12-08.md`；它不依赖维护者环境，
只要求 Node 24 与 DSH（peer 范围 `>=0.2.2-rc.1 <0.3.0`）。

## 未验证的范围

| 项 | 说明 |
|---|---|
| Linux / macOS | Linux 已在 Docker Desktop Linux 容器（Ubuntu 26.04.1 LTS, WSL2 内核, root）验证 0.3.4 的服务端/DSH/插件/真实对话；macOS、裸金属 Linux 桌面、非 root/安全策略、Linux 本机浏览器未测 |
| `map({op:"build"})` 截图建图 | 需要真实素材，包内不含 |
| 多地图 / MapSet / 跨图路线 | 包内只有一张图 |
| 车道图、VAR、LOG 回放 | 本图无对应数据 |
| DSH 版本 | 实测 rc.1 与 rc.5；peer 范围 `>=0.2.2-rc.1 <0.3.0` |
| 11 张本地 draft 图 | 不随包发布，未纳入 |
| 真实模型对话 | 0.3.3 已验证模型自主调用 `map`/`nav`；0.3.4 修复 near/search/nearest 的 INVALID_TOOL_OUTPUT 并复测；日常 `~/.dsh` 中的对话未单独跑（对话在隔离 headless profile）。Linux 容器内 headless 5 问亦通过（0.3.4） |
| 浏览器覆盖 | 0.3.4 仅 Chrome 160 headless + CDP（日常 `~/.dsh`、隔离环境与 Linux 容器端口映射）；有头 Chrome、Edge/Firefox/Safari 与 Linux 本机浏览器未测 |
| 非隔离 `~/.dsh` | 0.3.4 日常 Windows `~/.dsh` 与 Linux 容器 `/root/.dsh` 均已验证设置页（含高级模式）与包内 store（Chrome headless）；日常 Windows `~/.dsh` 的真实模型对话未单独跑（对话在隔离 headless profile） |

## 已知限制

以下为 0.2.5 复测后仍成立、且截至 0.3.6 仍需注意的行为；括号内注明后续版本的变化：

0.3.1 起，`Next:` 建议中的 `(x,y)` 坐标可直接复制（`resolve` 接受成对括号），
缺参数文案按实际缺失项报告。0.3.2 起，`where` 对小数坐标输出
`AT (4.5,9) cell=(4,9) ...`。

- `where` 对路线返回中点；0.3.0 起 `near`/`route` 接受该小数坐标（按 floor 吸附到格），
  0.3.1 起 `(4.5,9)` 这种带括号标签也可解析，0.3.2 起 `where` 用 `cell=(4,9)` 标出吸附格。
  路线中点是合成位置（`synthetic: true`），仅用于展示/`where`/`near`；若 floor 后的格是墙
  （实测 `rpg_dungeon_2` 的 `R.S1_C2` 中点 `(4.5,9)` → `(4,9)`，墙格），`route` 仍返回
  `NO_PATH` 是预期行为（不吸附最近可走格），路径端点请用实际实体如 `S1`/`C2`；把路线 id
  本身当作 `route.from` 也仍是 `NO_PATH`。
- `theta:true` 仍只在 grid8 生效；`rpg_dungeon_2` 是 grid4 不生效，但 0.3.1 起会报告 meta
  `theta:{used:false,reason:'UNSUPPORTED_MOVEMENT'}` 与文本
  ` | theta UNUSED (UNSUPPORTED_MOVEMENT)`，不再静默忽略。
- 审计按每次 store 访问记录。第 3 轮打开一次设置页并浏览详情，产生
  104 行 / 20068 字节；长期使用会触发 `maxBytes` / `maxFiles` 轮转。
  0.3.0 起可用 `security.audit.read: false` 关闭允许读记录（deny/写仍保留）。
  0.3.2 后 `tests/plugin.test.ts` 覆盖插件配置 `security.audit.read:false` 路径；
  2026-12-19 浏览器冒烟观测 148 行（allow/list=8, allow/read=68, allow/stat=70,
  degrade/read=2）。

## 如何报告问题

请开 GitHub Issue：<https://github.com/123cxk312/dsh-map/issues>。附上：

- `mapforge` 版本（`npm view mapforge version` 取 registry 最新版；
  取**已安装**版本用
  `node -p "JSON.parse(require('fs').readFileSync('node_modules/mapforge/package.json','utf8')).version"`）；
- 安装方式（npm / pnpm / `link:`）与 `nlink`（`fs.statSync(...).nlink`）；
- 是否设置了 `DSH_MAP_ROOT`，以及实际读到的 store 路径；
- 原始输出或最小复现命令；设置页问题另附 Console 第一条红色错误。
