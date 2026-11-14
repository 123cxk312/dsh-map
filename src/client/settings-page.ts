import type {
  ImportPlan,
  ImportRequest,
  MapAdminOverview,
  MapDetailSummary,
  MapPreview,
  RollbackTarget,
  SelfCheckReport,
} from '../host/admin.ts';
import type { ImportResult, RollbackResult } from '../host/admin-actions.ts';
import type { MapSummary } from '../map/types.ts';
import {
  badge,
  button,
  clear,
  disposeStyle,
  el,
  errorLine,
  injectStyle,
  notice,
  row,
  section,
  type Child,
} from './dom.ts';

/**
 * Settings page root.
 *
 * One mutable view state plus a single `render()`; every interaction mutates
 * state and re-renders. Remote calls resolve to `RemoteResult`, so the small
 * `call()` helper turns an error branch into a thrown error at one place
 * instead of at every call site.
 */

type TabId = 'overview' | 'maps' | 'import' | 'history' | 'diagnostics';

const TABS: ReadonlyArray<{ id: TabId; label: string }> = [
  { id: 'overview', label: '概览' },
  { id: 'maps', label: '地图' },
  { id: 'import', label: '导入' },
  { id: 'history', label: '冲突 / 回滚' },
  { id: 'diagnostics', label: '诊断' },
];

interface ViewState {
  tab: TabId;
  overview?: MapAdminOverview;
  maps: MapSummary[];
  selected?: string;
  detail?: MapDetailSummary;
  preview?: MapPreview;
  importPlan?: ImportPlan;
  selfcheck?: SelfCheckReport;
  error?: string;
  notice?: string;
  busy: boolean;
}

/** Unwrap one Remote result, throwing the Host's error when it failed. */
async function unwrap<T>(pending: Promise<DshClient.RemoteResult<T>>): Promise<T> {
  const result = await pending;
  if (result.ok) return result.value;
  throw new Error(`${result.error.code}: ${result.error.message}`);
}

export class MapSettingsPage {
  private readonly remote: DshClient.MapRemote;
  private readonly root: HTMLElement;
  private state: ViewState = { tab: 'overview', maps: [], busy: false };
  private importSource: ImportRequest['source'] = 'csv';
  private rollbackTargets: RollbackTarget[] | undefined;

  constructor(remote: DshClient.MapRemote) {
    this.remote = remote;
    this.root = el('div', { className: 'dsh-map-root' });
  }

  mount(): HTMLElement {
    injectStyle();
    void this.load();
    return this.root;
  }

  dispose(): void {
    disposeStyle();
  }

  private async load(): Promise<void> {
    await this.withBusy(async () => {
      this.state.overview = await unwrap(this.remote.overview());
      this.state.maps = await unwrap(this.remote.maps());
    });
  }

  private async withBusy(run: () => Promise<void>): Promise<void> {
    this.state = { ...this.state, busy: true, error: undefined, notice: undefined };
    this.render();
    try {
      await run();
    } catch (error) {
      this.state = {
        ...this.state,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.state = { ...this.state, busy: false };
      this.render();
    }
  }

  private render(): void {
    clear(this.root);
    this.root.append(this.renderTabs());
    if (this.state.error !== undefined) this.root.append(errorLine(this.state.error));
    if (this.state.notice !== undefined) this.root.append(notice(this.state.notice));
    switch (this.state.tab) {
      case 'overview':
        this.root.append(this.renderOverview());
        break;
      case 'maps':
        this.root.append(this.renderMaps());
        break;
      case 'import':
        this.root.append(this.renderImport());
        break;
      case 'history':
        this.root.append(this.renderHistory());
        break;
      case 'diagnostics':
        this.root.append(this.renderDiagnostics());
        break;
    }
  }

  private renderTabs(): HTMLElement {
    return el(
      'nav',
      { className: 'dsh-map-tabs' },
      TABS.map((tab) =>
        el('button', {
          className: 'dsh-map-tab',
          text: tab.label,
          type: 'button',
          disabled: this.state.busy && this.state.tab !== tab.id,
          onClick: () => {
            this.state = { ...this.state, tab: tab.id, notice: undefined };
            this.render();
            if (tab.id === 'overview' && this.state.overview === undefined) void this.load();
            if (tab.id === 'diagnostics' && this.state.selfcheck === undefined) {
              void this.runSelfCheck();
            }
          },
        }),
      ),
    );
  }

  private renderOverview(): HTMLElement {
    const overview = this.state.overview;
    if (overview === undefined) return section('概览', [el('p', { text: '加载中…' })]);
    return section('概览', [
      row('插件版本', overview.version),
      row('Schema', overview.schema),
      row('地图目录', overview.root),
      row('地图数', String(overview.maps)),
      row('实体数', String(overview.entities)),
      row('DYN actors', String(overview.dyn_actors)),
      row('LOG events', String(overview.log_events)),
      row('归档天数', String(overview.archived_days)),
      el(
        'div',
        { className: 'dsh-map-actions' },
        overview.health.map((entry) =>
          el('span', {}, [
            el('span', { text: entry.id }),
            badge(entry.ok ? 'ok' : 'fail', entry.ok ? 'ok' : 'fail'),
            el('span', { className: 'dsh-map-row-value', text: entry.detail }),
          ]),
        ),
      ),
    ]);
  }

  private renderMaps(): HTMLElement {
    const list = el(
      'div',
      { className: 'dsh-map-list' },
      this.state.maps.map((map) =>
        el('div', {
          className: 'dsh-map-list-item',
          text: `${map.id} v${map.version} ${map.size[0]}x${map.size[1]} ${map.name}`,
          title: `${map.game} · ${map.status}`,
          onClick: () => {
            void this.selectMap(map.id);
          },
        }),
      ),
    );
    const detail = this.state.detail;
    const children: Child[] = [list];
    if (detail !== undefined) {
      children.push(
        section(detail.id, [
          row('名称', detail.name),
          row('游戏', detail.game),
          row('版本', `v${detail.version} ${detail.status}`),
          row('尺寸', `${detail.size[0]}x${detail.size[1]}`),
          row('实体', String(detail.entities)),
          row('content hash', detail.hash),
          row('freeze hash', detail.freeze_hash ?? 'none'),
          row(
            'DYN',
            detail.dyn.present
              ? `rev=${detail.dyn.rev} actors=${detail.dyn.actors}`
              : 'none',
          ),
          row(
            'LOG',
            detail.log.present ? `${detail.log.events} events, ${detail.log.days} days` : 'none',
          ),
          row(
            '校验',
            `pass=${detail.validation.pass} fail=${detail.validation.fail} skip=${detail.validation.skipped}`,
          ),
          ...(detail.validation.failures.length === 0
            ? []
            : [errorLine(`失败项: ${detail.validation.failures.join(', ')}`)]),
          el(
            'div',
            { className: 'dsh-map-actions' },
            [
              button('预览', () => {
                void this.loadPreview(detail.id);
              }),
              button('刷新', () => {
                void this.selectMap(detail.id);
              }),
            ],
          ),
        ]),
      );
    }
    if (this.state.preview !== undefined) {
      children.push(
        section(`预览 · ${this.state.preview.view}`, [
          el(
            'div',
            {
              className: 'dsh-map-preview',
              title: `${this.state.preview.width}x${this.state.preview.height}`,
            },
            [
              // SVG text from this plugin's own renderer, not user input.
              Object.assign(document.createElement('div'), {
                innerHTML: this.state.preview.svg,
              }),
            ],
          ),
        ]),
      );
    }
    return section('地图', children);
  }

  private async selectMap(mapId: string): Promise<void> {
    await this.withBusy(async () => {
      this.state.selected = mapId;
      this.state.detail = await unwrap(this.remote.detail(mapId));
      this.state.preview = undefined;
      this.state.importPlan = undefined;
      this.rollbackTargets = undefined;
    });
  }

  private async loadPreview(mapId: string): Promise<void> {
    await this.withBusy(async () => {
      this.state.preview = await unwrap(this.remote.preview(mapId));
    });
  }

  private renderImport(): HTMLElement {
    const sourceInput = el('select', {
      className: 'dsh-map-input',
      onChange: (event) => {
        this.importSource = (event.target as HTMLSelectElement).value as ImportRequest['source'];
      },
    });
    for (const source of ['csv', 'json', 'tmx', 'ldtk', 'screenshots'] as const) {
      const option = document.createElement('option');
      option.value = source;
      option.textContent = source;
      sourceInput.append(option);
    }
    const pathInput = el('input', {
      className: 'dsh-map-input',
      placeholder: 'input/file.csv 或截图目录',
    });
    const idInput = el('input', {
      className: 'dsh-map-input',
      placeholder: 'map_id',
    });
    const nameInput = el('input', {
      className: 'dsh-map-input',
      placeholder: '显示名称（可选）',
    });

    const plan = this.state.importPlan;
    const children: Child[] = [
      el('div', { className: 'dsh-map-actions' }, [sourceInput, pathInput, idInput, nameInput]),
      el(
        'div',
        { className: 'dsh-map-actions' },
        [
          button(
            '校验并计划',
            () => {
              void this.planImport({
                source: this.importSource,
                path: pathInput.value,
                map_id: idInput.value,
                ...(nameInput.value.length === 0 ? {} : { name: nameInput.value }),
              });
            },
            { disabled: this.state.busy },
          ),
        ],
      ),
    ];
    if (plan !== undefined) {
      children.push(
        section(`导入计划 ${plan.map_exists ? '（覆盖现有地图）' : '（新建地图）'}`, [
          ...plan.steps.map((step) => row(step.step, step.detail)),
          ...(plan.warnings.length === 0
            ? []
            : [notice(`警告: ${plan.warnings.join('; ')}`)]),
          el('div', { className: 'dsh-map-actions' }, [
            button('确认写入', () => {
              void this.commitImport(plan.plan_id);
            }),
            button('取消', () => {
              this.state = { ...this.state, importPlan: undefined };
              this.render();
            }),
          ]),
        ]),
      );
    }
    return section('导入', children);
  }

  private async planImport(request: ImportRequest): Promise<void> {
    await this.withBusy(async () => {
      this.state.importPlan = await unwrap(this.remote.planImport(request));
    });
  }

  private async commitImport(planId: string): Promise<void> {
    await this.withBusy(async () => {
      const result: ImportResult = await unwrap(this.remote.commitImport(planId));
      this.state.importPlan = undefined;
      this.state.notice = `已写入 ${result.map_id} v${result.version}（${result.entities} 实体）`;
      this.state.maps = await unwrap(this.remote.maps());
      this.state.overview = await unwrap(this.remote.overview());
    });
  }

  private renderHistory(): HTMLElement {
    const detail = this.state.detail;
    if (detail === undefined) {
      return section('冲突 / 回滚', [el('p', { text: '先在“地图”页选择一张地图。' })]);
    }
    const children: Child[] = [];
    children.push(
      section(`DYN 冲突 · ${detail.id}`, [
        ...(detail.conflicts.length === 0
          ? [el('p', { text: '没有记录到冲突。' })]
          : detail.conflicts.map((conflict) =>
              row(
                `${conflict.actor_id ?? '*'} @${conflict.created_at.toFixed(0)}`,
                `op=${conflict.operation ?? '-'} rev=${conflict.expected_rev ?? '-'} version=${conflict.expected_version ?? '-'} ${conflict.message}`,
              ),
            )),
      ]),
    );
    children.push(
      section('版本与回滚', [
        el('p', {
          text: 'BASE 版本一旦 completed 即不可原地修改。当前格式只保存当前版本；只有存在版本快照时才能回滚。',
        }),
        el('div', { className: 'dsh-map-actions' }, [
          button('查看可回滚版本', () => {
            void this.loadRollbackTargets(detail.id);
          }),
          button('冻结当前版本', () => {
            void this.freeze(detail.id);
          }),
        ]),
      ]),
    );
    const targets = this.rollbackTargets;
    if (targets !== undefined) {
      children.push(
        section('可回滚目标', [
          ...targets.map((target) =>
            el('div', { className: 'dsh-map-list-item' }, [
              el('span', {
                text: `v${target.version} ${target.status} ${target.hash.slice(0, 19)}…`,
              }),
              button('回滚到此版本', () => {
                void this.rollback(detail.id, target.hash);
              }),
            ]),
          ),
        ]),
      );
    }
    return section('冲突 / 回滚', children);
  }

  private async loadRollbackTargets(mapId: string): Promise<void> {
    await this.withBusy(async () => {
      this.rollbackTargets = await unwrap(this.remote.rollbackTargets(mapId));
    });
  }

  private async rollback(mapId: string, hash: string): Promise<void> {
    await this.withBusy(async () => {
      const result: RollbackResult = await unwrap(this.remote.rollback(mapId, hash));
      this.state.notice = result.restored
        ? `已回滚到 v${result.to_version}`
        : `未回滚: ${result.reason ?? 'unknown'}`;
      this.state.detail = await unwrap(this.remote.detail(mapId));
    });
  }

  private async freeze(mapId: string): Promise<void> {
    await this.withBusy(async () => {
      const result = await unwrap(this.remote.freeze(mapId, 'settings'));
      this.state.notice = `已冻结 ${result.map_id} freeze=${result.freeze_hash.slice(0, 19)}…`;
      this.state.detail = await unwrap(this.remote.detail(mapId));
    });
  }

  private async runSelfCheck(): Promise<void> {
    await this.withBusy(async () => {
      this.state.selfcheck = await unwrap(this.remote.selfcheck());
    });
  }

  private renderDiagnostics(): HTMLElement {
    const report = this.state.selfcheck;
    if (report === undefined) {
      return section('诊断', [
        el('p', { text: '运行 selfcheck 检查存储、哈希与导航性能。' }),
        el('div', { className: 'dsh-map-actions' }, [
          button(
            '运行 selfcheck',
            () => {
              void this.runSelfCheck();
            },
            { disabled: this.state.busy },
          ),
        ]),
      ]);
    }
    return section('诊断', [
      row('结果', report.ok ? 'ok' : 'fail'),
      ...report.entries.map((entry) =>
        el('div', { className: 'dsh-map-row' }, [
          el('span', { className: 'dsh-map-row-label', text: entry.id }),
          el('span', {}, [
            badge(
              entry.status,
              entry.status === 'pass' ? 'ok' : entry.status === 'warn' ? 'warn' : 'fail',
            ),
            el('span', { className: 'dsh-map-row-value', text: entry.detail }),
          ]),
        ]),
      ),
      el('div', { className: 'dsh-map-actions' }, [
        button(
          '重新运行',
          () => {
            void this.runSelfCheck();
          },
          { disabled: this.state.busy },
        ),
      ]),
    ]);
  }
}
