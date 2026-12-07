# dsh-map 参数手册

适用版本：`0.2.0`
行号对应：2026-11-30 的 `main`（HEAD `4dabe1d`）
范围：本文只记录用户可配置项；内部开关单列并明确不建议设置。

## 1. 插件配置

配置来自 `cordis.patch.yml` 的 `config:`，由 `resolvePluginConfig` 校验（`src/config.ts:81-129`）。非法值抛 `ConfigError`，并在 `apply()` 构造任何对象之前中止（`src/config.ts:55-63`、`src/plugin.ts:187-192`）。

| 键 | 类型 | 默认 | 含义与校验 |
|---|---|---|---|
| `root` | `string?` | 未设置（走 §2） | store root；`DSH_MAP_ROOT` 仍优先（`src/config.ts:37-38`、`src/plugin.ts:57-59`）。非字符串抛 `ConfigError`（字段 `root`，`src/config.ts:131-137`）；`trim()` 后为空抛错（`src/config.ts:98`）；含 NUL 抛错（`src/config.ts:99`）。只校验形状，不校验目录是否存在 |
| `defaultMap` | `string?` | 未设置；随包 `cordis.patch.yml:5` 设为 `rpg_dungeon_2` | `map`/`nav` 省略 `map` 时的默认图；必须匹配 `^[a-z0-9][a-z0-9_]*$`（`src/config.ts:15`、`src/config.ts:102-105`）。只校验 ID 形状，不校验该图是否存在 |
| `mode` | `'lite' \| 'advanced'` | `'lite'` | 设置页初始密度；运行时可切换，不是权限开关（`src/config.ts:26-28`、`src/config.ts:107-113`）。未知值抛 `ConfigError`（字段 `mode`） |
| `security` | `Record<string, unknown>` | 未设置，用 `resolveSecurityConfig` 默认 | SafeFs 的 mode/roots/deny/limits/audit；这里只要求 plain object（`src/config.ts:115-121`），字段在 `resolveSecurityConfig` 消费（`src/security/config.ts:44-53`、`src/plugin.ts:190-192`） |

合法示例（四个键各一行）：

```yaml
- insert:
    - id: dsh-map
      name: mapforge
      config:
        root: /srv/dsh-maps
        defaultMap: rpg_dungeon_2
        mode: advanced
        security:
          limits:
            maxReadBytes: 33554432
```

非法示例（都会在加载期失败，不会带着错误配置运行）：

| 写法 | 结果 |
|---|---|
| `defaultmap: rpg_dungeon_2`（未知键） | `dsh-map config: defaultmap is not a known option (expected one of: root, defaultMap, mode, security)`（`src/config.ts:87-91`） |
| `root: "   "` | `dsh-map config: root must not be empty`（`src/config.ts:98`） |
| `defaultMap: RPG_Dungeon` | `dsh-map config: defaultMap must match ...`（`src/config.ts:102-105`） |
| `mode: full` | `dsh-map config: mode must be one of: lite, advanced`（`src/config.ts:107-113`） |

两条硬规则：

1. 未知键直接拒绝，不静默忽略；错误消息会列出允许的四个键（`src/config.ts:87-91`）。
2. 错误消息格式是 `dsh-map config: <field> ...`，字段名就是第一个非法键（`src/config.ts:55-63`）。

`root` 只检查 `trim()` 非空，返回的仍是调用方给的原始字符串（`src/plugin.ts:59`）；不会自动规范化或去空格。

## 2. root 解析顺序

`resolveRoot`（`src/plugin.ts:56-67`）按以下顺序取第一个命中的结果：

1. `process.env.DSH_MAP_ROOT`：`trim()` 后非空才生效（`src/plugin.ts:57-58`）。
2. `config.root`：`trim()` 后非空才生效（`src/plugin.ts:59`）。
3. `<cwd>/maps`：`resolve('maps')`，存在才用（`src/plugin.ts:60-61`）。
4. 构建产物旁的 `../maps`：从 `import.meta.url` 所在目录向上一级，存在才用（`src/plugin.ts:62-63`）。（npm 安装时即包内 `maps/`，0.2.1 起随包发布 `rpg_dungeon_2`）
5. `$DSH_HOME/dsh-map/maps`：`DSH_HOME` 空或纯空白时用 `~/.dsh`（`src/plugin.ts:64-66`）。

前者命中即返回，不会继续往后看。最常见的误配是同时设置了 `DSH_MAP_ROOT` 和 `config.root`：`DSH_MAP_ROOT` 胜出（`src/plugin.ts:57-59`）。

第 5 步只是**返回路径**；`resolveRoot` 不创建目录。第一次真正写入时才由 store 建目录。

## 3. 环境变量

| 变量 | 位置 | 含义 | 默认/注意 |
|---|---|---|---|
| `DSH_MAP_ROOT` | `src/plugin.ts:57` | 地图库根；最高优先级 | `trim()` 后为空则忽略，继续走 §2 |
| `DSH_HOME` | `src/plugin.ts:64` | DSH home；只用于第 5 步拼 `dsh-map/maps` | 空或纯空白时用 `~/.dsh`（`src/plugin.ts:65`） |
| `DSH_MAP_FFMPEG_ROOT` | `src/vision/ffmpeg.ts:22` | 额外的 ffmpeg **允许根目录**，不是二进制路径 | `tools/ffmpeg`（相对 cwd）本身也在允许根列表中（`src/vision/ffmpeg.ts:18-25`）；候选路径 `realpath` 后必须落在允许根内（`src/vision/ffmpeg.ts:32-48`） |
| `DSH_FFMPEG` | `src/vision/ffmpeg.ts:52` | 显式 ffmpeg 二进制路径 | 必须带路径分隔符（`src/vision/ffmpeg.ts:29-31`），且 `realpath` 后在允许根内（`src/vision/ffmpeg.ts:32-48`）；否则 `FFMPEG_NOT_FOUND` / `FFMPEG_NOT_ALLOWED` |

`DSH_MAP_FFMPEG_ROOT` 与 `DSH_FFMPEG` 的区别：前者是目录白名单，后者是文件路径；两者都受 allowlist 约束。

**`NODE_ENV` 是内部开关，不是用户配置。** 它只在内部放松守卫：`MapStore.list()` 的降级告警（`src/map/store.ts:866`）、interpret 报告的非 SafeFs 写入（`src/image/interpret/report.ts:441`），以及 `src/security/fallback.ts:18` 的测试 fallback。不要把它写进用户配置，也不要建议用户设置。

## 4. 安全限额

默认值定义在 `src/security/limits.ts:3-12`：

| 字段 | 数值 | 人类可读 | 含义 |
|---|---:|---|---|
| `maxReadBytes` | 67,108,864 | 64 MiB | 单次读取上限 |
| `maxWriteBytes` | 268,435,456 | 256 MiB | 单次写入上限 |
| `maxImportBytes` | 67,108,864 | 64 MiB | 单次导入源上限 |
| `maxImagePixels` | 100,000,000 | 1 亿像素 | 解码图像像素上限 |
| `maxMapTiles` | 16,777,216 | 4096×4096 | 地图格数上限 |
| `maxFilesPerDir` | 10,000 | 1 万 | 单目录文件数上限 |
| `maxVideoFrames` | 100,000 | 10 万帧 | 视频抽帧上限 |
| `maxVideoDurationSec` | 7,200 | 2 小时 | 视频时长上限 |

覆盖方式：`security.limits` 传部分对象，和默认值**浅合并**（`src/security/config.ts:81`、`src/security/limits.ts:14-16`）。示例：

```yaml
security:
  limits:
    maxReadBytes: 33554432
```

`src/config.ts` 只校验 `security` 是 plain object（`src/config.ts:115-121`），不会逐字段校验 limits；真正的合并在 `resolveSecurityConfig`。

## 5. 拒绝清单

默认 24 条，定义在 `src/security/config.ts:12-42`；测试显式断言长度为 24（`tests/security-policy.test.ts:172`）。

**`security.deny` 一旦提供就是整体替换默认表，不是追加**（`src/security/config.ts:80`）；传空数组等于清空默认拒绝表。要保留默认项，必须把默认值全部抄回去再加自己的。

```text
凭据（3）          **/.dsh-dev/.credentials.yaml  **/.credentials.yaml  **/auth.json
环境文件（2）      **/.env  **/.env.*
密钥/证书（5）     **/*.pem  **/*.key  **/*.p12  **/id_rsa  **/id_ed25519
包管理器/网络（2） **/.npmrc  **/.netrc
存档（5）          **/*.sav  **/save  **/save.json  **/save_*.json  **/saves/**
DPAPI（2）         **/*.dpapi  **/secrets.dpapi
审计目录（1）      **/.audit/**
仓库/依赖（4）     **/.git/**  **/.git  **/node_modules/**  **/node_modules
```

合计 3 + 2 + 5 + 2 + 5 + 2 + 1 + 4 = 24。

存档规则是刻意收窄的：`**/save*` 会误伤 `save.ts` / `saveFile.ts`，所以只保留实际存档形状（`src/security/config.ts:22-24`）；不要改回宽通配。

匹配口径：root 内按相对路径匹配；没有命中 root 时对全路径和 basename 都尝试（`src/security/policy.ts:160-171`）。所以“拒绝”不是只匹配文件名。

## 6. 地图库布局

以下以 `maps/rpg_dungeon_2` 的真实 19 个文件为准（`git ls-files maps/rpg_dungeon_2`）：

```text
maps/<id>/
├─ base.json                      BASE：id/game/layers/entities/derived；不含 meta 的易变字段
├─ meta.json                      清单、版本、hashes、files、validation 计数
├─ visual.json / visual.bin / visual.png   静态视觉（只含 NPC，不含 player）
├─ map.characters.png             由 base+visual 渲染的地形+NPC 图，不含主角
├─ preview.png / preview.svg      交付预览
├─ validation.json                B-01..B-26 四态报告
├─ README.md                      本图说明与 hash recipe
├─ chunks/<cx>_<cy>/walkable.bin  64×64 可走位图，stride=8
├─ chunks/<cx>_<cy>/terrain.rle   64×64 void/floor/wall
├─ chunks/<cx>_<cy>/solid.bin     横版实心层；按需存在，rpg_dungeon_2 没有
├─ dyn/state.json                 dsh-map/dyn/2 运行时事实（可读 dyn/1）
├─ dyn/player.png                 主角精灵
├─ dyn/dyn.sqlite                 SQLite WAL 后端
├─ dyn/backend.json               后端选择，当前为 {"backend":"sqlite"}
├─ var/<var_id>.json              条件覆盖补丁（quest/save）
├─ var/<var_id>.preview.png/.svg  VAR 预览；按需生成
├─ log/events.jsonl               append-only 事件日志；首次写入才创建
├─ versions/<hex>.json + <hex>/chunks/   回滚快照；内容变化保存前写入，保留 5 份
└─ interpret/{provenance.bin,interpret.json}  仅 interpret 流程的图；rpg_dungeon_2 没有
```

当前图的实际存在情况：

- `chunks/` 只有 `walkable.bin` 与 `terrain.rle`（`base.json` 的 `layers` 只有 `walkable` / `terrain` / `regions`）。
- `dyn/` 有 4 个文件：`state.json`、`player.png`、`dyn.sqlite`、`backend.json`。
- `var/` 有 1 个 VAR（`q12_done.json`）和 2 个预览（`.preview.png` / `.preview.svg`）。
- `log/`、`versions/`、`interpret/` 都**不存在**：它们按需创建，不是每张图必有。

来源：

- `log/` 的目录名与文件名由 `src/map/log.ts:2-3` 与 `src/map/log-store.ts:82-87` 决定。
- `versions/` 由 `src/map/store.ts:1652-1653`（目录）、`src/map/store.ts:1688-1737`（写入）产生；保留数 5 见 `src/map/store.ts:268-269`；快照内含 `chunks/` 见 `src/map/store.ts:1702` 与回读路径 `src/map/store.ts:1862`。
- `interpret/` 由 `src/image/interpret/emit-base.ts:362-374` 写入；freeze 闸要求 `provenance.bin` 见 `src/map/store.ts:109-116`。

`maps/mapset.json` 与 `showcase.html` 是本地生成物，不随仓库发布。`maps/` 在 `.gitignore:3` 被整体忽略，但 `maps/rpg_dungeon_2` 的 19 个文件是 tracked 示例（`git ls-files maps`）——“ignored”不等于“不存在”。

## 7. 容器 / CI 建议

- **Node ≥ 24**：`package.json:8-10` 的 `engines` 与 `README.md:25` 都要求 24；`npm test` 的 `--test-global-setup` 只有 Node 24 可用（`package.json:77`）。Node 22 会在测试启动前报错，不要写进镜像。
- **`sharp` 是原生依赖**（`package.json:86-89`）：`npm ci` 必须在目标 OS/arch 内执行，不能把 Windows 的 `node_modules` 复制进 Linux 容器。CI 只覆盖 `windows-latest` 与 `ubuntu-latest`（`.github/workflows/ci.yml:19`）；**容器镜像未在仓库内验证（未测）**，不要写成“已验证”。
- **8.3 短名**：GitHub Windows runner 的 `%TEMP%` 在 `C:\Users\RUNNER~1\…`。早前把 `~1` 规则套到整条绝对路径，导致 311 个测试在 2026-11-30 以 `FS_UNSUPPORTED_PATH` 失败。现在只展开“已存在前缀”的短名（`src/security/policy.ts:296-324`），返回调用者原本的词法路径；`SafeFs` 随后用 `realpath` 再判一次，必须同时允许短名和长名两种拼写，否则会被当成符号链接逃逸或重复弹审批（`src/security/safe-fs.ts:513-519`；回归测试 `tests/security-policy.test.ts:175-195`）。Linux 容器没有 8.3 短名，但不要因此删掉这段 Windows 逻辑。
- **`maps/` 是数据不是源码**：`.gitignore:3` 忽略整个目录，仓库只保留 `maps/rpg_dungeon_2` 作为示例（`README.md:45`）；容器运行时用 `DSH_MAP_ROOT` 或 `root` 挂载外部地图库，不要把用户地图烤进镜像。`test-resources/` 同样不发布，缺它时 59 个测试 skip 是预期（`README.md:47`）。
