/**
 * Section wiring for the settings page.
 *
 * Divided from `index.ts` on purpose: this module decides *what* to register
 * and *when*, while `index.ts` owns the React-shaped components. The split
 * keeps every ordering rule testable in plain Node.
 *
 * Two orderings matter, and both were wrong at least once:
 *
 * 1. **The slot must be declared before it is registered.** DSH's
 *    `SlotCore.register` throws when the owner entry has not declared the slot:
 *
 *    ```text
 *    slot "settings.section" is not declared (a parent entry's children table
 *    must declare it)
 *    ```
 *
 *    That throw happens inside `apply`, so a premature registration does not
 *    fail one feature — the navigation entry never appears at all.
 *    `ctx.slots.inject` waits for the declaration and re-runs the callback if a
 *    new owner declares the slot again.
 *
 * 2. **The Remote namespace arrives asynchronously, and may never arrive.**
 *    `$mount` only *grants* the endpoints; the namespace service
 *    (`remote.mapAdmin`) is provided by a child fiber afterwards. There are
 *    three independent ways to end up with a permanent spinner, so all three are
 *    handled explicitly:
 *
 *    - `$mount` rejects → the Host refused the contribution (a real error).
 *    - `$mount` never settles → the mount queue is stalled.
 *    - `$mount` resolves but the namespace never appears → the child fiber never
 *      activated.
 *
 *    Each stage is reported to the page, and a bounded poll reads the service
 *    directly (`ctx.get`) instead of trusting a single accessor read.
 */

import { buildClientContribution } from '../host/admin-descriptors.ts';
import { LOCALE_NAMESPACE } from './locales.ts';
import type { MapSettingsPage } from './settings-page.ts';

/** The slot key both DSH and this plugin spell out. */
export const SECTION_SLOT = 'settings.section';
/** Optional navigation glyph addressed by the matching section id. */
export const SECTION_ICON_SLOT = 'settings.section.icon';
/** Navigation position: ahead of the built-in sections. */
export const SECTION_ORDER = 20;

/** How often to re-read the namespace service while waiting. */
export const NAMESPACE_POLL_MS = 150;
/** When `$mount` itself is considered stalled. */
export const MOUNT_TIMEOUT_MS = 5_000;
/** When the namespace is considered unavailable for good. */
export const NAMESPACE_TIMEOUT_MS = 15_000;

/**
 * Inner markup of `plugin/icon.svg`, minus the outer `<svg>` element.
 *
 * The nav row renders the icon slot through React, so the contribution must be
 * a React element — returning a DOM node throws during reconcile and the whole
 * section renders blank. Keeping the shapes here (rather than the markup) lets
 * `index.ts` build the element and lets tests assert the geometry.
 */
export const SECTION_ICON_SHAPES = {
  /** Background plate. */
  plate: 'rect',
  /** Grid lines suggesting a tiled map. */
  grid: [
    'M16 8v48',
    'M32 8v48',
    'M48 8v48',
    'M8 16h48',
    'M8 32h48',
    'M8 48h48',
  ],
  /** The route polyline. */
  route: 'M11 51 L21 41 L29 45 L39 31 L47 35 L53 25',
  /** Start marker. */
  start: { x: 11, y: 51, r: 4.5 },
  /** Goal pennant. */
  goal: 'M51.5 25V13.5l10 5.5-10 5.5z',
  /** Goal pole. */
  pole: { x: 50, y: 25, width: 3, height: 10, rx: 1.5 },
} as const;

export interface WiringContext {
  readonly slots: DshClient.Slots;
  readonly remote: DshClient.RemoteService & { readonly mapAdmin?: DshClient.MapRemote };
  readonly locale: DshClient.Locale;
  effect(callback: () => () => void, label?: string): () => void;
  /** Start a child fiber once the named services are available. */
  inject(
    names: readonly string[],
    callback: (ctx: WiringContext) => void | (() => void),
  ): { dispose(): Promise<void> };
  /** Read a service by its exact key, without the accessor mixin. */
  get?(name: string): unknown;
}

export interface WiringOptions {
  /** Build the section component; called once per registration. */
  readonly component: () => unknown;
  /** Build the navigation glyph; must return a React element. */
  readonly icon?: () => unknown;
  /** Override the poll interval (tests use a short one). */
  readonly pollMs?: number;
  /** Override the mount stall deadline (tests use a short one). */
  readonly mountTimeoutMs?: number;
  /** Override the namespace deadline (tests use a short one). */
  readonly namespaceTimeoutMs?: number;
}

/**
 * Install the section entry, the Remote mount, and the namespace wait.
 *
 * @param ctx - client context providing `slots`, `remote`, and `locale`.
 * @param page - the page instance the entry renders.
 * @param options - component and glyph factories supplied by the React entry.
 * @returns one disposer that withdraws every install.
 */
export function installSettingsSection(
  ctx: WiringContext,
  page: MapSettingsPage,
  options: WiringOptions,
): () => void {
  const pollMs = options.pollMs ?? NAMESPACE_POLL_MS;
  const mountTimeoutMs = options.mountTimeoutMs ?? MOUNT_TIMEOUT_MS;
  const namespaceTimeoutMs = options.namespaceTimeoutMs ?? NAMESPACE_TIMEOUT_MS;

  // Read the namespace without relying on the accessor mixin: `ctx.get` is the
  // plain service lookup and works from any context, including this callback.
  const readNamespace = (): DshClient.MapRemote | undefined => {
    const direct = ctx.get?.('remote.mapAdmin');
    if (direct !== undefined) return direct as DshClient.MapRemote;
    return ctx.remote.mapAdmin;
  };

  // One poller per install; every exit path clears it.
  let poller: ReturnType<typeof setInterval> | undefined;
  let mountTimer: ReturnType<typeof setTimeout> | undefined;
  let namespaceTimer: ReturnType<typeof setTimeout> | undefined;
  let attached = false;

  const stopWaiting = (): void => {
    if (poller !== undefined) clearInterval(poller);
    if (mountTimer !== undefined) clearTimeout(mountTimer);
    if (namespaceTimer !== undefined) clearTimeout(namespaceTimer);
    poller = undefined;
    mountTimer = undefined;
    namespaceTimer = undefined;
  };

  /** Hand the namespace to the page exactly once. */
  const tryAttach = (stage: string): boolean => {
    if (attached) return true;
    const remote = readNamespace();
    if (remote === undefined) return false;
    attached = true;
    stopWaiting();
    page.notifyRemoteStage('namespace-ready');
    page.attachRemote(remote);
    console.info(`[dsh-map] mapAdmin namespace attached (${stage})`);
    return true;
  };

  // 1. Grant this consumer its endpoints.
  page.notifyRemoteStage('mounting');
  const disposeMount = ctx.effect(() => {
    let cancelled = false;
    let unmount: (() => Promise<void> | void) | undefined;
    void ctx.remote
      .$mount(buildClientContribution())
      .then((dispose) => {
        if (cancelled) {
          void dispose();
          return;
        }
        unmount = dispose;
        page.notifyRemoteStage('mount-resolved');
        void tryAttach('mount-resolved');
      })
      .catch((error: unknown) => {
        stopWaiting();
        page.notifyRemoteFailed(
          `settings Remote mount failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    return () => {
      cancelled = true;
      void unmount?.();
    };
  }, 'dsh-map: settings remote mount');

  // 2. `$mount` settling is not the same as the namespace existing. Wait for
  //    the child fiber through the supported dependency wait...
  const namespaceWait = ctx.inject(['remote.mapAdmin'], (namespaceCtx) => {
    if (attached) return;
    const remote = namespaceCtx.remote.mapAdmin ?? readNamespace();
    if (remote === undefined) return;
    attached = true;
    stopWaiting();
    page.notifyRemoteStage('namespace-ready');
    page.attachRemote(remote);
    console.info('[dsh-map] mapAdmin namespace attached (inject)');
  });

  // ...and poll as well. A dependency wait can be satisfied before the service
  // is reachable through this context, and a stalled mount produces no event at
  // all; the poll covers both without depending on which one it was.
  poller = setInterval(() => {
    void tryAttach('poll');
  }, pollMs);

  // 3. Turn a permanently absent namespace into a named failure, and name the
  //    stage it stopped at. A page that never reports anything is untestable by
  //    the person using it.
  mountTimer = setTimeout(() => {
    if (attached) return;
    page.notifyRemoteStage('mount-slow');
  }, mountTimeoutMs);
  namespaceTimer = setTimeout(() => {
    if (attached) return;
    stopWaiting();
    page.notifyRemoteFailed(
      `mapAdmin namespace did not appear within ${String(namespaceTimeoutMs)}ms ` +
        `(mount settled=${page.stage() !== 'mounting'}). ` +
        'The Host registered the endpoints; the browser namespace was never provided.',
    );
  }, namespaceTimeoutMs);

  // 4. The entry waits only for its slot. It must never depend on the Remote.
  const disposeSection = ctx.slots.inject(SECTION_SLOT, () => {
    const dispose = ctx.slots.register(
      {
        name: SECTION_SLOT,
        id: 'dsh-map',
        order: SECTION_ORDER,
        locale: LOCALE_NAMESPACE,
        label: () => ctx.locale.bind(LOCALE_NAMESPACE)('nav'),
      },
      options.component(),
    );
    // The entry is the only externally visible part of this plugin, so one boot
    // line is the cheapest way to tell "mounted" from "silently absent".
    console.info('[dsh-map] settings section registered (order %d)', SECTION_ORDER);
    return dispose;
  });

  // 5. The glyph is independently declared; a composition without icons must
  //    not take the entry down with it.
  const disposeIcon = ctx.slots.inject(SECTION_ICON_SLOT, () =>
    ctx.slots.register(
      { name: SECTION_ICON_SLOT, id: 'dsh-map' },
      options.icon ?? (() => createSectionIconElement()),
    ),
  );

  return () => {
    stopWaiting();
    disposeIcon();
    disposeSection();
    void namespaceWait.dispose();
    disposeMount();
  };
}

/**
 * Fallback glyph element.
 *
 * Overridden by `index.ts`, which has the host's `react` singleton; this exists
 * so the wiring stays usable without it (tests, defensive paths). It returns a
 * plain description object rather than a DOM node because the caller decides how
 * to mount it.
 */
function createSectionIconElement(): unknown {
  return { type: 'svg', props: { viewBox: '0 0 64 64', 'aria-hidden': 'true' } };
}
