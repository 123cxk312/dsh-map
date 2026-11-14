/**
 * Copy for the map settings page.
 *
 * DSH resolves a contributor's `locale` namespace through `ctx.locale.bind()`
 * at render time and passes the bound function in as the `t` prop. Every string
 * the shell paints (the nav label above all) must exist here; a missing key
 * falls back to the raw key, so `nav` would render literally.
 *
 * `zh` and `en` are provided. DSH walks its own fallback chain and ends at
 * `en`, so an unlisted locale reads as English instead of breaking.
 */

export const LOCALE_NAMESPACE = 'dshMap';

export const LOCALES: Record<string, Record<string, string>> = {
  zh: {
    nav: '地图',
    'common.loading': '加载中…',

    'state.connecting': '正在连接地图服务…',
    'state.elapsed': '已等待',
    'state.stage.mounting': '阶段：请求 Host 授权端点',
    'state.stage.mount-resolved': '阶段：端点已授权，等待命名空间服务',
    'state.stage.mount-slow': '阶段：端点授权耗时异常',
    'state.stage.namespace-ready': '阶段：命名空间就绪',
    'state.slowMount': '端点授权超过 5 秒；若持续无进展，Host 侧可能仍在启动。',
    'state.failed': '地图服务未连接',
    'state.failedHint': 'map / nav 工具与地图数据仍然可用；此页需要已连接的浏览器会话。',
    'state.retry': '重新检测',

    'overview.title': '概览',
    'overview.version': '插件版本',
    'overview.schema': 'Schema',
    'overview.root': '地图目录',
    'overview.maps': '地图数',
    'overview.entities': '实体数',
    'overview.dynActors': 'DYN actors',
    'overview.logEvents': 'LOG events',
    'overview.archivedDays': '归档天数',
    'overview.tokens': 'Token（估算，仅记录）',
    'overview.tokensEmpty': '暂无记录',
    'overview.mean': '均值',
    'overview.max': '峰值',

    'mode.lite': '轻量',
    'mode.advanced': '高级',

    'maps.title': '地图',
    'maps.empty': '地图库为空。',

    'detail.name': '名称',
    'detail.game': '游戏',
    'detail.version': '版本',
    'detail.size': '尺寸',
    'detail.entities': '实体',
    'detail.contentHash': 'content hash',
    'detail.freezeHash': 'freeze hash',
    'detail.dyn': 'DYN',
    'detail.log': 'LOG',
    'detail.validation': '校验',
    'detail.failures': '失败项',
    'detail.preview': '预览',
    'detail.refresh': '刷新',
    'detail.previewTitle': '预览',

    'import.title': '导入',
    'import.hint': '路径相对 store root（默认 maps/）；读取外部目录需要 approval。',
    'import.pathPlaceholder': 'input/file.csv 或截图目录',
    'import.namePlaceholder': '显示名称（可选）',
    'import.plan': '校验并计划',
    'import.planTitle': '导入计划',
    'import.overwrites': '（覆盖现有地图）',
    'import.creates': '（新建地图）',
    'import.warnings': '警告',
    'import.commit': '确认写入',
    'import.cancel': '取消',
    'import.entities': '实体',

    'history.title': '冲突 / 回滚',
    'history.pickMap': '先在「地图」页选择一张地图。',
    'history.conflicts': 'DYN 冲突',
    'history.noConflicts': '没有记录到冲突。',
    'history.versions': '版本与回滚',
    'history.immutable':
      'BASE 版本一旦 completed 即不可原地修改。当前格式只保存当前版本；只有存在版本快照时才能回滚。',
    'history.targets': '查看可回滚版本',
    'history.targetsTitle': '可回滚目标',
    'history.freeze': '冻结当前版本',
    'history.rollbackTo': '回滚到此版本',
    'history.rolledBack': '已回滚到',
    'history.notRestored': '未回滚:',
    'history.frozen': '已冻结',

    'diagnostics.title': '诊断',
    'diagnostics.hint': '运行 selfcheck 检查存储、文件 hash 与导航性能。',
    'diagnostics.run': '运行 selfcheck',
    'diagnostics.rerun': '重新运行',
    'diagnostics.result': '结果',
  },
  en: {
    nav: 'Map',
    'common.loading': 'Loading…',

    'state.connecting': 'Connecting to the map service…',
    'state.elapsed': 'waited',
    'state.stage.mounting': 'stage: asking the Host for the endpoints',
    'state.stage.mount-resolved': 'stage: endpoints granted, waiting for the namespace',
    'state.stage.mount-slow': 'stage: granting the endpoints is taking too long',
    'state.stage.namespace-ready': 'stage: namespace ready',
    'state.slowMount':
      'Granting the endpoints took over 5s; if nothing progresses the Host may still be starting.',
    'state.failed': 'Map service is not connected',
    'state.failedHint':
      'The map/nav tools and map data still work; this page needs a live browser session.',
    'state.retry': 'Check again',

    'overview.title': 'Overview',
    'overview.version': 'Plugin version',
    'overview.schema': 'Schema',
    'overview.root': 'Map root',
    'overview.maps': 'Maps',
    'overview.entities': 'Entities',
    'overview.dynActors': 'DYN actors',
    'overview.logEvents': 'LOG events',
    'overview.archivedDays': 'Archived days',
    'overview.tokens': 'Tokens (estimated, record only)',
    'overview.tokensEmpty': 'no records yet',
    'overview.mean': 'mean',
    'overview.max': 'max',

    'mode.lite': 'Lite',
    'mode.advanced': 'Advanced',

    'maps.title': 'Maps',
    'maps.empty': 'The map library is empty.',

    'detail.name': 'Name',
    'detail.game': 'Game',
    'detail.version': 'Version',
    'detail.size': 'Size',
    'detail.entities': 'Entities',
    'detail.contentHash': 'content hash',
    'detail.freezeHash': 'freeze hash',
    'detail.dyn': 'DYN',
    'detail.log': 'LOG',
    'detail.validation': 'Validation',
    'detail.failures': 'Failures',
    'detail.preview': 'Preview',
    'detail.refresh': 'Refresh',
    'detail.previewTitle': 'Preview',

    'import.title': 'Import',
    'import.hint': 'Paths are relative to the store root (default maps/); external roots need approval.',
    'import.pathPlaceholder': 'input/file.csv or screenshot directory',
    'import.namePlaceholder': 'Display name (optional)',
    'import.plan': 'Validate and plan',
    'import.planTitle': 'Import plan',
    'import.overwrites': '(overwrites the existing map)',
    'import.creates': '(creates a new map)',
    'import.warnings': 'Warnings',
    'import.commit': 'Write',
    'import.cancel': 'Cancel',
    'import.entities': 'entities',

    'history.title': 'Conflicts / Rollback',
    'history.pickMap': 'Pick a map on the Maps page first.',
    'history.conflicts': 'DYN conflicts',
    'history.noConflicts': 'No conflicts recorded.',
    'history.versions': 'Versions and rollback',
    'history.immutable':
      'A completed BASE version is immutable. Only the current version is stored; rollback needs a version snapshot to exist.',
    'history.targets': 'List rollback targets',
    'history.targetsTitle': 'Rollback targets',
    'history.freeze': 'Freeze current version',
    'history.rollbackTo': 'Roll back to this version',
    'history.rolledBack': 'Rolled back to',
    'history.notRestored': 'Not restored:',
    'history.frozen': 'Frozen',

    'diagnostics.title': 'Diagnostics',
    'diagnostics.hint': 'Run selfcheck to verify the store, file hashes, and navigation budget.',
    'diagnostics.run': 'Run selfcheck',
    'diagnostics.rerun': 'Run again',
    'diagnostics.result': 'Result',
  },
};
