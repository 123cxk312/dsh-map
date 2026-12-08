import type {
  ImportPlan,
  ImportRequest,
  MapAdminOverview,
  MapDetailSummary,
  MapPreview,
  RollbackTarget,
  SelfCheckReport,
  ValidationFailure,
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
 * state and re-renders. Remote calls resolve to `RemoteResult`, so `unwrap()`
 * turns an error branch into a thrown error at one place instead of at every
 * call site.
 *
 * The page does not own the Remote: the plugin passes a getter because the
 * namespace is mounted asynchronously and may never arrive. That yields three
 * honest states — connecting, failed (with the Host's reason), ready — instead
 * of a panel stuck on "loading" forever.
 */

type TabId = 'overview' | 'maps' | 'import' | 'history' | 'diagnostics';

/**
 * Which tab belongs to which display mode.
 *
 * Mirrors `MODE_TABS` in `src/config.ts`; duplicated rather than imported so the
 * browser bundle never pulls the Host config module. The test asserts the two
 * stay equal.
 */
const MODE_TABS: Record<'lite' | 'advanced', readonly TabId[]> = {
  lite: ['overview', 'maps'],
  advanced: ['overview', 'maps', 'import', 'history', 'diagnostics'],
};

const TABS: ReadonlyArray<{ id: TabId; key: string }> = [
  { id: 'overview', key: 'overview.title' },
  { id: 'maps', key: 'maps.title' },
  { id: 'import', key: 'import.title' },
  { id: 'history', key: 'history.title' },
  { id: 'diagnostics', key: 'diagnostics.title' },
];

interface ViewState {
  tab: TabId;
  /** Effective display density; undefined until the Host's overview arrives. */
  mode?: 'lite' | 'advanced';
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
  /**
   * The freeze confirmation, when open.
   *
   * A rendered state rather than a `window.confirm()` or an appended overlay: `confirm()` returns
   * `undefined` under jsdom, so the accept path would be untestable, and `render()` starts with
   * `clear(this.root)`, which erases anything appended outside the state tree.
   */
  confirmFreeze?: {
    mapId: string;
    status: string;
    version: number;
    hash: string;
    validation: MapDetailSummary['validation'];
    blockers: readonly { readonly code: string; readonly message: string }[];
    acknowledged: boolean;
  };
  /** The rollback confirmation, when open. State only: opening it must never write. */
  confirmRollback?: {
    mapId: string;
    hash: string;
    version: number;
    status: string;
  };
}

/** The cancel button's id, so focus can be placed on the safe choice when the panel opens. */
const FREEZE_CANCEL_ID = 'dsh-map-freeze-cancel';
const ROLLBACK_CANCEL_ID = 'dsh-map-rollback-cancel';

/**
 * Render the checks that did not run, split by *why* they did not run.
 *
 * The split used to be a hard-coded set of ids (`B-10`, `B-22`) because the report
 * only had `skip`, which conflated "this map has no such feature" with "the tool
 * could not measure it". The report now carries `unmeasured` as its own status, so
 * the split comes from the data rather than from a list that has to be maintained
 * by hand — and a check added tomorrow lands in the right group without an edit.
 *
 * @param unmeasuredChecks - checks whose status is `unmeasured`.
 * @param skippedChecks - checks whose status is `skip`.
 * @returns nothing, or one or two disclosures depending on what is present.
 */
function renderIncompleteGroups(
  unmeasuredChecks: readonly ValidationFailure[],
  skippedChecks: readonly ValidationFailure[],
): Child[] {
  return [
    ...(unmeasuredChecks.length === 0
      ? []
      : [
          renderCollapsedIssues(
            `${t('detail.unmeasured')} ${String(unmeasuredChecks.length)} — ${t('detail.unmeasuredWhy')}`,
            unmeasuredChecks,
          ),
        ]),
    ...(skippedChecks.length === 0
      ? []
      : [
          renderCollapsedIssues(
            `${t('detail.skipped')} ${String(skippedChecks.length)} — ${t('detail.skippedWhy')}`,
            skippedChecks,
          ),
        ]),
  ];
}

/** Connection state of the Remote namespace backing this page. */
type LinkState =
  | { readonly kind: 'connecting' }
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: 'ready'; readonly remote: DshClient.MapRemote };

/**
 * How far the handshake has progressed.
 *
 * The page reports this while connecting so a stalled mount is distinguishable
 * from a slow one; without it "connecting" covers three different failures.
 */
export type LinkStage =
  | 'mounting'
  | 'mount-resolved'
  | 'mount-slow'
  | 'namespace-ready'

/**
 * Translate one key in this plugin's namespace.
 *
 * DSH binds a namespace per contributor and hands the bound function to the
 * section component as the `t` prop. The page keeps one module-level binding
 * because every render path needs it; the entry point installs it once.
 */
let translate: (key: string) => string = (key) => key;

export function setTranslator(fn: (key: string) => string): void {
  translate = fn;
}

function t(key: string): string {
  return translate(key);
}

/** Unwrap one Remote result, throwing the Host's error when it failed. */
async function unwrap<T>(pending: Promise<DshClient.RemoteResult<T>>): Promise<T> {
  const result = await pending;
  if (result.ok) return result.value;
  throw new Error(`${result.error.code}: ${result.error.message}`);
}

/**
 * Render one group of validation failures.
 *
 * Each entry reads as `<id> <name>` followed by what it measured and what it
 * required, because "失败项: B-12" alone is unactionable: the reader cannot tell
 * whether the map is wrong or the machine was merely slow.
 *
 * @param title - group heading, already translated.
 * @param issues - the failing checks.
 * @param tone - `fail` paints the heading red, `warn` mutes it.
 */
function renderValidationIssues(
  title: string,
  issues: readonly ValidationFailure[],
  tone: 'fail' | 'warn',
): Child[] {
  if (issues.length === 0) return [];
  return [
    el('div', { className: 'dsh-map-issues' }, [
      el('p', { className: `dsh-map-issues-title dsh-map-tone-${tone}`, text: title }),
      ...issues.map((issue) => renderIssueRow(issue)),
    ]),
  ];
}

/**
 * Render skipped checks behind a disclosure.
 *
 * A skip is not a defect: it means this map does not have the feature being
 * checked (no DYN actors, no jump links, not a first-person map). Collapsed by
 * default so the panel does not present twelve non-issues with the same weight
 * as a real failure.
 *
 * @param summary - the disclosure label, already translated.
 * @param issues - the skipped checks.
 */
function renderCollapsedIssues(summary: string, issues: readonly ValidationFailure[]): Child {
  const details = el('details', { className: 'dsh-map-skipped' });
  details.append(
    el('summary', { className: 'dsh-map-skipped-summary', text: summary }),
    ...issues.map((issue) => renderIssueRow(issue)),
  );
  return details;
}

/**
 * Split skipped checks by what the skip means.
 *
 * `not measured` and `not applicable` share a status but not a meaning: the
 * first is a missing tool run that would pass on a healthy map, the second is a
 * map that simply has no such feature. Showing them as one list was why a
 * healthy map read as a dozen problems.
 *
 * @param issues - every skipped check.
 * @returns nothing, one disclosure, or two depending on what is present.
 */
function renderSkippedGroups(issues: readonly ValidationFailure[]): Child[] {
  // Kept as a thin alias for the old call site: `skippedDetails` now holds only
  // genuine skips, so everything here is "this map has no such feature".
  return renderIncompleteGroups([], issues);
}

/** One check row: id, name, measured metric, requirement, and any detail. */
function renderIssueRow(issue: ValidationFailure): HTMLElement {
  return el('div', { className: 'dsh-map-issue' }, [
    el('span', { className: 'dsh-map-issue-id', text: issue.id }),
    el('span', { className: 'dsh-map-issue-name', text: issue.name }),
    ...(issue.metric === null
      ? []
      : [
          el('span', {
            className: 'dsh-map-issue-metric',
            text: `${t('detail.measured')} ${issue.metric}`,
          }),
        ]),
    ...(issue.expected === null
      ? []
      : [
          el('span', {
            className: 'dsh-map-issue-expected',
            text: `${t('detail.expected')} ${issue.expected}`,
          }),
        ]),
    ...(issue.details === null
      ? []
      : [el('p', { className: 'dsh-map-issue-details', text: issue.details })]),
  ]);
}

export class MapSettingsPage {
  private readonly resolveRemote: () => DshClient.MapRemote | undefined;
  private readonly root: HTMLElement;
  private state: ViewState = { tab: 'overview', maps: [], busy: false };
  private importSource: ImportRequest['source'] = 'csv';
  private rollbackTargets: RollbackTarget[] | undefined;
  private linkState: LinkState = { kind: 'connecting' };
  private linkStage: LinkStage = 'mounting';
  /** When the page started waiting, used for the elapsed-time readout. */
  private waitingSince = Date.now();
  private mounted = false;
  /** The Remote handed over by the wiring once `remote.mapAdmin` exists. */
  private remote: DshClient.MapRemote | undefined;

  constructor(resolveRemote: () => DshClient.MapRemote | undefined) {
    this.resolveRemote = resolveRemote;
    this.root = el('div', { className: 'dsh-map-root' });
  }

  /**
   * Mount the page and return its root element.
   *
   * Idempotent: React may run an effect twice (StrictMode, or a remount when
   * the namespace changes), and mounting twice would duplicate every row.
   */
  mount(): HTMLElement {
    injectStyle();
    this.mounted = true;
    this.syncLinkState();
    return this.root;
  }

  dispose(): void {
    this.mounted = false;
    disposeStyle();
  }

  /**
   * The wiring calls this once `remote.mapAdmin` is provided.
   *
   * @param remote - the live namespace.
   * @returns a disposer the wiring runs when the namespace goes away, so the
   *   page reports "connecting" again instead of calling a withdrawn service.
   */
  attachRemote(remote: DshClient.MapRemote): () => void {
    this.remote = remote;
    this.linkState = { kind: 'ready', remote };
    this.render();
    void this.load();
    return () => {
      if (this.remote !== remote) return;
      this.remote = undefined;
      this.linkState = { kind: 'connecting' };
      this.linkStage = 'mounting';
      this.waitingSince = Date.now();
      this.render();
    };
  }

  /**
   * Record how far the handshake got.
   *
   * @param stage - the milestone the wiring just reached.
   */
  notifyRemoteStage(stage: LinkStage): void {
    if (this.linkState.kind === 'ready') return;
    const changed = this.linkStage !== stage;
    this.linkStage = stage;
    if (stage === 'mounting') this.waitingSince = Date.now();
    if (changed) this.render();
  }

  /** The stage the handshake is currently at; the wiring reads it for messages. */
  stage(): LinkStage {
    return this.linkStage;
  }

  /** The wiring calls this when the contribution could not be mounted at all. */
  notifyRemoteFailed(reason: string): void {
    this.linkState = { kind: 'failed', reason };
    this.render();
  }

  /**
   * Render the state that matches the namespace we currently hold.
   *
   * `attachRemote` is the only path to `ready`; this exists for the first
   * render and for a retry after a failure.
   */
  private syncLinkState(): void {
    if (this.linkState.kind === 'failed') {
      this.render();
      return;
    }
    const remote = this.remote ?? this.resolveRemote();
    if (remote === undefined) {
      this.linkState = { kind: 'connecting' };
      this.render();
      return;
    }
    this.linkState = { kind: 'ready', remote };
    this.render();
  }

  /** Resolve the namespace, or fail loudly: callers only run in the ready state. */
  private requireRemote(): DshClient.MapRemote {
    const remote = this.remote ?? this.resolveRemote();
    if (remote === undefined) {
      const error = new Error(t('state.failed'));
      this.linkState = { kind: 'failed', reason: error.message };
      throw error;
    }
    return remote;
  }

  private async load(): Promise<void> {
    await this.withBusy(async () => {
      const remote = this.requireRemote();
      const overview = await unwrap(remote.overview());
      this.state.overview = overview;
      // The Host's configured mode seeds the page; the switch is local after
      // that so a user can look at the advanced tabs without editing config.
      if (this.state.mode === undefined) this.state.mode = overview.mode;
      this.state.maps = await unwrap(remote.maps());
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
    if (!this.mounted) return;
    clear(this.root);

    // The link state decides the whole body: a page that cannot reach the Host
    // says so, rather than rendering tabs that silently do nothing.
    if (this.linkState.kind === 'failed') {
      this.root.append(this.renderLinkFailure(this.linkState.reason));
      return;
    }
    if (this.linkState.kind === 'connecting') {
      // A bare spinner is untestable by the person looking at it: "connecting"
      // covers three different failures. Show the stage and how long we waited.
      const elapsed = Math.max(0, Math.round((Date.now() - this.waitingSince) / 1000));
      this.root.append(
        section(t('state.connecting'), [
          el('p', { className: 'dsh-map-row-label', text: t(`state.stage.${this.linkStage}`) }),
          el('p', { className: 'dsh-map-row-label', text: `${t('state.elapsed')} ${String(elapsed)}s` }),
        ]),
      );
      if (this.linkStage === 'mount-slow') {
        this.root.append(notice(t('state.slowMount')));
      }
      return;
    }

    this.root.append(this.renderTabs());
    if (this.state.error !== undefined) this.root.append(errorLine(this.state.error));
    if (this.state.notice !== undefined) this.root.append(notice(this.state.notice));
    // A mode switch never leaves the page on a tab the mode hides.
    const visible = MODE_TABS[this.state.mode ?? 'lite'];
    const active = visible.includes(this.state.tab) ? this.state.tab : (visible[0] ?? 'overview');
    switch (active) {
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
    // The panel is part of the same render pass, not an overlay: `render()` starts with `clear(this.root)`,
    // so anything appended outside the state tree would vanish on the next busy tick.
    if (this.state.confirmFreeze !== undefined) {
      this.root.append(this.renderFreezeConfirm(this.state.confirmFreeze));
      // Focus the safe choice. Confirm is reachable by Tab, not by hitting Enter on a reflex.
      this.root.querySelector<HTMLElement>(`#${FREEZE_CANCEL_ID}`)?.focus();
    }
    if (this.state.confirmRollback !== undefined) {
      this.root.append(this.renderRollbackConfirm(this.state.confirmRollback));
      // Same rule as freeze: the destructive button must not be the focused one.
      this.root.querySelector<HTMLElement>(`#${ROLLBACK_CANCEL_ID}`)?.focus();
    }
  }

  /** Switch display density. Only changes what is painted, never what exists. */
  private setMode(mode: 'lite' | 'advanced'): void {
    const visible = MODE_TABS[mode];
    this.state = {
      ...this.state,
      mode,
      tab: visible.includes(this.state.tab) ? this.state.tab : (visible[0] ?? 'overview'),
      notice: undefined,
    };
    this.render();
  }

  /**
   * Test seam for the mode switch.
   *
   * The production path is a button click inside `renderTabs`; a test cannot
   * synthesize that without a full event system, so it drives the same method.
   */
  setModeForTest(mode: 'lite' | 'advanced'): void {
    this.setMode(mode);
  }

  /** A failed link keeps the nav entry: the user must see why nothing works. */
  private renderLinkFailure(reason: string): HTMLElement {
    return section(t('state.failed'), [
      errorLine(reason),
      el('p', { className: 'dsh-map-notice', text: t('state.failedHint') }),
      el('div', { className: 'dsh-map-actions' }, [
        button(t('state.retry'), () => {
          this.linkState = { kind: 'connecting' };
          this.render();
        }),
      ]),
    ]);
  }

  private renderTabs(): HTMLElement {
    const mode = this.state.mode ?? 'lite';
    const visible = MODE_TABS[mode];
    return el(
      'div',
      { className: 'dsh-map-tabbar' },
      [
        el(
          'nav',
          { className: 'dsh-map-tabs' },
          TABS.filter((tab) => visible.includes(tab.id)).map((tab) =>
            el('button', {
              className: 'dsh-map-tab',
              text: t(tab.key),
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
        ),
        el('div', { className: 'dsh-map-mode' }, [
          button(t('mode.lite'), () => {
            this.setMode('lite');
          }, { disabled: mode === 'lite' }),
          button(t('mode.advanced'), () => {
            this.setMode('advanced');
          }, { disabled: mode === 'advanced' }),
        ]),
      ],
    );
  }

  private renderOverview(): HTMLElement {
    const overview = this.state.overview;
    if (overview === undefined) {
      return section(t('overview.title'), [el('p', { text: t('common.loading') })]);
    }
    return section(t('overview.title'), [
      row(t('overview.version'), overview.version),
      row(t('overview.schema'), overview.schema),
      row(t('overview.root'), overview.root),
      row(t('overview.maps'), String(overview.maps)),
      row(t('overview.entities'), String(overview.entities)),
      row(t('overview.dynActors'), String(overview.dyn_actors)),
      row(t('overview.logEvents'), String(overview.log_events)),
      row(t('overview.archivedDays'), String(overview.archived_days)),
      // Token numbers are observations only; the label says so.
      row(
        t('overview.tokens'),
        overview.tokens.records === 0
          ? t('overview.tokensEmpty')
          : `${String(overview.tokens.records)} · ${t('overview.mean')} ${String(overview.tokens.mean)} · ${t('overview.max')} ${String(overview.tokens.max)}`,
      ),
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
    const list =
      this.state.maps.length === 0
        ? el('p', { text: t('maps.empty') })
        : el(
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
          row(t('detail.name'), detail.name),
          row(t('detail.game'), detail.game),
          row(t('detail.version'), `v${detail.version} ${detail.status}`),
          row(t('detail.size'), `${detail.size[0]}x${detail.size[1]}`),
          row(t('detail.entities'), String(detail.entities)),
          row(t('detail.contentHash'), detail.hash),
          row(t('detail.freezeHash'), detail.freeze_hash ?? 'none'),
          row(
            t('detail.dyn'),
            // `error` first: telling the user "none" about a backend that exists
            // but cannot be parsed would hide the one fact worth acting on.
            detail.dyn.status === 'error'
              ? `${t('detail.dynError')}: ${detail.dyn.error ?? '?'}`
              : detail.dyn.status === 'ok'
                ? `rev=${detail.dyn.rev} actors=${detail.dyn.actors}`
                : 'none',
          ),
          row(
            t('detail.log'),
            // Same three-way split as DYN: an unreadable log must not render as
            // "none", which is the healthiest possible reading.
            detail.log.status === 'error'
              ? `${t('detail.logError')}: ${detail.log.error ?? '?'}`
              : detail.log.status === 'ok'
                ? `${detail.log.events} events, ${detail.log.days} days`
                : 'none',
          ),
          row(
            t('detail.validation'),
            `pass=${detail.validation.pass} fail=${detail.validation.fail} skip=${detail.validation.skipped} unmeasured=${detail.validation.unmeasured}`,
          ),
          // Four outcomes, four presentations. A failure is a problem; a skip means
          // this map has no such feature; `unmeasured` means the check applies but
          // could not be decided. Mixing them made a not-measured check read as a
          // pass, so they never share a list.
          ...(detail.validation.failureDetails.length === 0
            ? [
                el('p', {
                  className: 'dsh-map-check-ok',
                  text: `${t('detail.noFailures')} (${String(detail.validation.pass)} ${t('detail.checksPassed')})`,
                }),
              ]
            : renderValidationIssues(
                `${t('detail.failures')} (${String(detail.validation.failureDetails.length)})`,
                detail.validation.failureDetails,
                'fail',
              )),
          ...renderIncompleteGroups(
            detail.validation.unmeasuredDetails,
            detail.validation.skippedDetails,
          ),
          el('div', { className: 'dsh-map-actions' }, [
            button(
              t('detail.preview'),
              () => {
                void this.loadPreview(detail.id);
              },
              { disabled: this.state.busy },
            ),
            button(t('detail.refresh'), () => {
              void this.selectMap(detail.id);
            }),
          ]),
        ]),
      );

      // The preview sits directly under the map it describes. It used to be
      // appended after the whole section, which pushed it below the fold of a
      // 220px scroll box, so a click looked like it did nothing.
      if (this.state.busy && this.state.preview === undefined) {
        children.push(section(t('detail.previewTitle'), [el('p', { text: t('detail.previewLoading') })]));
      }
      const preview = this.state.preview;
      if (preview !== undefined) {
        children.push(
          section(t('detail.previewTitle'), [
            el('div', { className: 'dsh-map-preview-caption' }, [
              el('span', { text: `${t('detail.previewView')} ${preview.view}` }),
              el('span', { text: `${t('detail.previewSize')} ${preview.width}×${preview.height}` }),
              el('span', { text: `${t('detail.previewPrimitives')} ${preview.primitives}` }),
            ]),
            el('div', { className: 'dsh-map-preview' }, [
              // SVG text from this plugin's own renderer, not user input.
              Object.assign(document.createElement('div'), {
                innerHTML: preview.svg,
              }),
            ]),
          ]),
        );
      }
    }
    return section(t('maps.title'), children);
  }

  private async selectMap(mapId: string): Promise<void> {
    await this.withBusy(async () => {
      this.state.selected = mapId;
      this.state.detail = await unwrap(this.requireRemote().detail(mapId));
      this.state.preview = undefined;
      this.state.importPlan = undefined;
      this.rollbackTargets = undefined;
    });
  }

  private async loadPreview(mapId: string): Promise<void> {
    await this.withBusy(async () => {
      // Typert validates positional arity, not optionality: `view` is declared as a
      // second parameter, so the call must supply it. Passing undefined keeps the
      // default view.
      this.state.preview = await unwrap(this.requireRemote().preview(mapId, undefined));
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
      placeholder: t('import.pathPlaceholder'),
    });
    const idInput = el('input', {
      className: 'dsh-map-input',
      placeholder: 'map_id',
    });
    const nameInput = el('input', {
      className: 'dsh-map-input',
      placeholder: t('import.namePlaceholder'),
    });

    const plan = this.state.importPlan;
    const children: Child[] = [
      el('p', { className: 'dsh-map-row-label', text: t('import.hint') }),
      el('div', { className: 'dsh-map-actions' }, [sourceInput, pathInput, idInput, nameInput]),
      el('div', { className: 'dsh-map-actions' }, [
        button(
          t('import.plan'),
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
      ]),
    ];
    if (plan !== undefined) {
      children.push(
        section(
          `${t('import.planTitle')} ${plan.map_exists ? t('import.overwrites') : t('import.creates')}`,
          [
            ...plan.steps.map((step) => row(step.step, step.detail)),
            ...(plan.warnings.length === 0
              ? []
              : [notice(`${t('import.warnings')}: ${plan.warnings.join('; ')}`)]),
            el('div', { className: 'dsh-map-actions' }, [
              button(t('import.commit'), () => {
                void this.commitImport(plan.plan_id);
              }),
              button(t('import.cancel'), () => {
                this.state = { ...this.state, importPlan: undefined };
                this.render();
              }),
            ]),
          ],
        ),
      );
    }
    return section(t('import.title'), children);
  }

  private async planImport(request: ImportRequest): Promise<void> {
    await this.withBusy(async () => {
      this.state.importPlan = await unwrap(this.requireRemote().planImport(request));
    });
  }

  private async commitImport(planId: string): Promise<void> {
    await this.withBusy(async () => {
      const remote = this.requireRemote();
      const result: ImportResult = await unwrap(remote.commitImport(planId));
      this.state.importPlan = undefined;
      this.state.notice = `${result.map_id} v${result.version} · ${result.entities} ${t('import.entities')}`;
      this.state.maps = await unwrap(remote.maps());
      this.state.overview = await unwrap(remote.overview());
    });
  }

  private renderHistory(): HTMLElement {
    const detail = this.state.detail;
    if (detail === undefined) {
      return section(t('history.title'), [el('p', { text: t('history.pickMap') })]);
    }
    const children: Child[] = [];
    children.push(
      section(`${t('history.conflicts')} · ${detail.id}`, [
        ...(detail.conflicts.length === 0
          ? [el('p', { text: t('history.noConflicts') })]
          : detail.conflicts.map((conflict) =>
              row(
                `${conflict.actor_id ?? '*'} @${conflict.created_at.toFixed(0)}`,
                `op=${conflict.operation ?? '-'} rev=${conflict.expected_rev ?? '-'} version=${conflict.expected_version ?? '-'} ${conflict.message}`,
              ),
            )),
      ]),
    );
    children.push(
      section(t('history.versions'), [
        el('p', { className: 'dsh-map-row-label', text: t('history.immutable') }),
        el('div', { className: 'dsh-map-actions' }, [
          button(t('history.targets'), () => {
            void this.loadRollbackTargets(detail.id);
          }),
          button(t('history.freeze'), () => {
            this.openFreezeConfirm(detail.id);
          }, { disabled: detail.status === 'completed' }),
        ]),
      ]),
    );
    const targets = this.rollbackTargets;
    if (targets !== undefined) {
      children.push(
        section(t('history.targetsTitle'), [
          ...targets.map((target) =>
            el('div', { className: 'dsh-map-list-item' }, [
              el('span', {
                text: `v${target.version} ${target.status} ${target.hash.slice(0, 19)}…`,
              }),
              button(t('history.rollbackTo'), () => {
                // Rollback writes a new version; open a confirmation instead of writing on the first click.
                this.openRollbackConfirm(detail.id, target);
              }),
            ]),
          ),
        ]),
      );
    }
    return section(t('history.title'), children);
  }

  private async loadRollbackTargets(mapId: string): Promise<void> {
    await this.withBusy(async () => {
      this.rollbackTargets = await unwrap(this.requireRemote().rollbackTargets(mapId));
    });
  }

  private async rollback(mapId: string, hash: string): Promise<void> {
    await this.withBusy(async () => {
      const remote = this.requireRemote();
      const result: RollbackResult = await unwrap(remote.rollback(mapId, hash));
      this.state.notice = result.restored
        ? `${t('history.rolledBack')} v${result.to_version}`
        : `${t('history.notRestored')} ${result.reason ?? 'unknown'}`;
      this.state.detail = await unwrap(remote.detail(mapId));
    });
  }

  /**
   * Open the freeze confirmation. Pure local state: this must never freeze anything.
   *
   * The first click is deliberately harmless — it can be cancelled, and the confirm button stays disabled
   * until the irreversible-warning checkbox is ticked. A single misclick cannot destroy a map.
   */
  private openFreezeConfirm(mapId: string): void {
    const detail = this.state.detail;
    if (detail === undefined || detail.id !== mapId) return;
    this.state = {
      ...this.state,
      confirmFreeze: {
        mapId,
        status: detail.status,
        version: detail.version,
        hash: detail.hash,
        validation: detail.validation,
        blockers: detail.freeze_blockers,
        acknowledged: false,
      },
      error: undefined,
      notice: undefined,
    };
    this.render();
  }

  private closeFreezeConfirm(): void {
    this.state = { ...this.state, confirmFreeze: undefined };
    this.render();
  }

  private async confirmFreeze(): Promise<void> {
    const pending = this.state.confirmFreeze;
    // Both gates are checked here, not only in the button's `disabled`: a stale render must not be able to
    // freeze, and `disabled` is a property of one DOM node, not of the operation.
    if (pending === undefined || !pending.acknowledged || pending.blockers.length > 0) return;
    this.state = { ...this.state, confirmFreeze: undefined };
    await this.withBusy(async () => {
      const remote = this.requireRemote();
      const result = await unwrap(remote.freeze(pending.mapId));
      this.state.notice = `${t('freeze.done')} ${result.map_id} freeze=${result.freeze_hash.slice(0, 19)}…`;
      this.state.detail = await unwrap(remote.detail(pending.mapId));
    });
  }

  /**
   * Open the rollback confirmation. Pure local state: this must never write.
   *
   * A rollback appends a new version and changes the map's status, so the first click is deliberately harmless.
   */
  private openRollbackConfirm(mapId: string, target: RollbackTarget): void {
    this.state = {
      ...this.state,
      confirmRollback: {
        mapId,
        hash: target.hash,
        version: target.version,
        status: target.status,
      },
      error: undefined,
      notice: undefined,
    };
    this.render();
  }

  private closeRollbackConfirm(): void {
    this.state = { ...this.state, confirmRollback: undefined };
    this.render();
  }

  private async confirmRollback(): Promise<void> {
    const pending = this.state.confirmRollback;
    if (pending === undefined) return;
    this.state = { ...this.state, confirmRollback: undefined };
    await this.rollback(pending.mapId, pending.hash);
  }

  /**
   * The rollback confirmation panel.
   *
   * Shows the exact target (version, status, hash) because "roll back" is not a description of a destination.
   * Escape closes it, and the cancel button is focused so a stray Enter does not write.
   */
  private renderRollbackConfirm(pending: NonNullable<ViewState['confirmRollback']>): HTMLElement {
    const panel = section(t('history.rollbackTo'), [
      el('p', { className: 'dsh-map-notice', text: t('history.rollbackWarning') }),
      row(t('detail.version'), `v${String(pending.version)} ${pending.status}`),
      row(t('detail.contentHash'), pending.hash),
      el('div', { className: 'dsh-map-actions dsh-map-confirm' }, [
        el('button', {
          className: 'dsh-map-button',
          id: ROLLBACK_CANCEL_ID,
          text: t('freeze.cancel'),
          onClick: () => {
            this.closeRollbackConfirm();
          },
        }),
        button(t('history.rollbackConfirm'), () => {
          void this.confirmRollback();
        }),
      ]),
    ]);
    // Bound on the panel, not on `document`: a document listener outlives this render and would close other
    // panels later. `stopPropagation` keeps Escape from reaching a form above.
    panel.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      this.closeRollbackConfirm();
    });
    return panel;
  }

  /**
   * The confirmation panel.
   *
   * Four sections in a fixed order: what freezing means, what is about to be frozen, every blocker, and the
   * actions. The measured validation summary is shown because "no defect detected" and "this is the map you
   * meant" are different claims, and the second one is not a thing a checker can make.
   */
  private renderFreezeConfirm(pending: NonNullable<ViewState['confirmFreeze']>): HTMLElement {
    const blocked = pending.blockers.length > 0;
    const summary =
      `pass=${String(pending.validation.pass)} fail=${String(pending.validation.fail)} ` +
      `skip=${String(pending.validation.skipped)} unmeasured=${String(pending.validation.unmeasured)}`;

    const panel = section(t('history.freeze'), [
      el('p', { className: 'dsh-map-notice', text: t('freeze.warning') }),
      row(t('freeze.state'), `${pending.mapId} v${String(pending.version)} ${pending.status}`),
      row(t('detail.contentHash'), pending.hash),
      row(t('detail.validation'), summary),
      ...(blocked
        ? [
            el('p', { className: 'dsh-map-row-label', text: t('freeze.blockers') }),
            ...pending.blockers.map((blocker) =>
              el('p', { className: 'dsh-map-error', text: `${blocker.code}: ${blocker.message}` }),
            ),
            el('p', { className: 'dsh-map-error', text: t('freeze.blocked') }),
          ]
        : [el('p', { className: 'dsh-map-row-label', text: t('freeze.noBlockers') })]),
      el('div', { className: 'dsh-map-actions dsh-map-confirm' }, [
        el('button', {
          className: 'dsh-map-button',
          id: FREEZE_CANCEL_ID,
          text: t('freeze.cancel'),
          onClick: () => {
            this.closeFreezeConfirm();
          },
        }),
        el('label', { className: 'dsh-map-row-label dsh-map-check' }, [
          el('input', {
            type: 'checkbox',
            checked: pending.acknowledged,
            onChange: (event: Event) => {
              const current = this.state.confirmFreeze;
              if (current === undefined) return;
              // Read the box's own value rather than flipping the stored one: the DOM has already applied the
              // click, and inverting a possibly-stale flag makes the state disagree with what is on screen.
              const target = event.target as HTMLInputElement | null;
              const acknowledged = target !== null && 'checked' in target ? target.checked : !current.acknowledged;
              this.state = { ...this.state, confirmFreeze: { ...current, acknowledged } };
              this.render();
            },
          }),
          el('span', { text: t('freeze.acknowledge') }),
        ]),
        button(t('freeze.confirm'), () => {
          void this.confirmFreeze();
        }, { disabled: blocked || !pending.acknowledged }),
      ]),
    ]);

    // Escape closes the panel. Bound on the panel itself, not on `document` or `this.root`: a listener on either
    // outlives this render (they are never re-created), so after the panel closed, Escape would also clear an
    // import form the user is filling in. The panel is built fresh on every render, so this listener goes with
    // it. `stopPropagation` keeps the key from reaching a form above; there is no `preventDefault` because a
    // `<section>` has no cancelable default action.
    panel.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      this.closeFreezeConfirm();
    });
    return panel;
  }

  private async runSelfCheck(): Promise<void> {
    await this.withBusy(async () => {
      this.state.selfcheck = await unwrap(this.requireRemote().selfcheck());
    });
  }

  private renderDiagnostics(): HTMLElement {
    const report = this.state.selfcheck;
    if (report === undefined) {
      return section(t('diagnostics.title'), [
        el('p', { className: 'dsh-map-row-label', text: t('diagnostics.hint') }),
        el('div', { className: 'dsh-map-actions' }, [
          button(
            t('diagnostics.run'),
            () => {
              void this.runSelfCheck();
            },
            { disabled: this.state.busy },
          ),
        ]),
      ]);
    }
    return section(t('diagnostics.title'), [
      row(t('diagnostics.result'), report.ok ? 'ok' : 'fail'),
      el('p', {
        className: 'dsh-map-row-label',
        text:
          report.scope === 'smoke'
            ? t('diagnostics.scopeSmoke')
            : t('diagnostics.scopeFull'),
      }),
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
          t('diagnostics.rerun'),
          () => {
            void this.runSelfCheck();
          },
          { disabled: this.state.busy },
        ),
      ]),
    ]);
  }
}
