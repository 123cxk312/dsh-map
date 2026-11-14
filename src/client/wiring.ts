/**
 * Section wiring for the settings page.
 *
 * Divided from `index.ts` on purpose: this module decides *what* to register
 * and *when*, while `index.ts` owns the React-shaped components. The split
 * keeps every ordering rule testable in plain Node.
 *
 * Two orderings matter, and both were wrong in the first implementation:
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
 * 2. **The Remote namespace arrives asynchronously.** `$mount` only *grants*
 *    the endpoints; the namespace service (`remote.mapAdmin`) is provided by a
 *    child fiber afterwards. `ctx.inject(['remote.mapAdmin'], …)` is the
 *    supported wait: it runs the callback once the service exists and disposes
 *    it when the namespace goes away. Polling or a one-shot notification would
 *    miss that window and leave the page blank.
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
}

export interface WiringOptions {
  /** Build the section component; called once per registration. */
  readonly component: () => unknown;
  /** Build the navigation glyph; must return a React element. */
  readonly icon?: () => unknown;
}

/** How long the page may wait for the namespace before it reports failure. */
const NAMESPACE_TIMEOUT_MS = 10_000;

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
  // 1. Grant this consumer its endpoints. `$mount` resolves once the descriptor
  //    group is installed; it does not mean the namespace is callable yet.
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
      })
      .catch((error: unknown) => {
        page.notifyRemoteFailed(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
      void unmount?.();
    };
  }, 'dsh-map: settings remote mount');

  // 2. Wait for the namespace service itself, then hand it to the page. This is
  //    the supported dependency wait; the timeout only turns an infinite
  //    "connecting" into a named failure.
  const namespaceWait = ctx.inject(['remote.mapAdmin'], (namespaceCtx) => {
    const remote = namespaceCtx.remote.mapAdmin;
    if (remote === undefined) return;
    return page.attachRemote(remote);
  });
  const timeout = setTimeout(() => {
    page.notifyRemoteFailed(
      `${SECTION_SLOT}: remote.mapAdmin did not become available within ${String(NAMESPACE_TIMEOUT_MS)}ms`,
    );
  }, NAMESPACE_TIMEOUT_MS);

  // 3. The entry waits only for its slot. It must never depend on the Remote.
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

  // 4. The glyph is independently declared; a composition without icons must
  //    not take the entry down with it.
  const disposeIcon = ctx.slots.inject(SECTION_ICON_SLOT, () =>
    ctx.slots.register(
      { name: SECTION_ICON_SLOT, id: 'dsh-map' },
      options.icon ?? (() => createSectionIconElement()),
    ),
  );

  return () => {
    clearTimeout(timeout);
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
