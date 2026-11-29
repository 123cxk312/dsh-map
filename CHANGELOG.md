# Changelog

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
