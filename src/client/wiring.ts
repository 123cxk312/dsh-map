/**
 * Section wiring for the settings page.
 *
 * Kept free of React on purpose: `index.ts` builds the component (it needs the
 * host's `react` singleton), while everything that decides *what* to register
 * and *when* lives here. That split lets the ordering rules be tested in plain
 * Node without a JSX toolchain.
 *
 * The ordering rule is the whole reason this module exists. DSH's
 * `SlotCore.register` throws when the target slot has not been declared by its
 * owner entry:
 *
 * ```text
 * slot "settings.section" is not declared (a parent entry's children table
 * must declare it)
 * ```
 *
 * That throw happens inside `apply`, so a premature registration does not fail
 * one feature — it takes the plugin's browser half down and the navigation
 * entry never appears. `ctx.slots.inject` is the supported way to wait for a
 * declaration, and it re-runs the callback if a new owner declares the slot
 * again (the settings shell remounts).
 *
 * The Remote mount is deliberately separate: whether the Host answers is a
 * runtime condition, and it must never decide whether the entry exists.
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
 * The navigation glyph, markup from `plugin/icon.svg` inlined.
 *
 * The shell renders the icon slot inline in its nav row and supplies `size` and
 * `active` props; a DOM node is cheaper here than a React tree, and the glyph is
 * static. `aria-hidden` because the nav row already carries the label.
 */
const ICON_SVG = `<svg viewBox="0 0 64 64" role="presentation" aria-hidden="true" width="100%" height="100%">
  <rect width="64" height="64" rx="14" fill="#0d1b2a"/>
  <g stroke="#3d6fa8" stroke-width="1.5" opacity="0.55">
    <path d="M16 8v48M32 8v48M48 8v48M8 16h48M8 32h48M8 48h48"/>
  </g>
  <path d="M11 51 L21 41 L29 45 L39 31 L47 35 L53 25" fill="none" stroke="#ffd166" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="11" cy="51" r="4.5" fill="#2ecc71"/>
  <path d="M51.5 25V13.5l10 5.5-10 5.5z" fill="#ff5a5f"/>
  <rect x="50" y="25" width="3" height="10" rx="1.5" fill="#e8ecf1"/>
</svg>`;

/** Build the glyph element the shell mounts into its nav row. */
export function createSectionIcon(): HTMLElement {
  const host = document.createElement('span');
  host.style.display = 'block';
  host.innerHTML = ICON_SVG;
  return host;
}

export interface WiringContext {
  readonly slots: DshClient.Slots;
  readonly remote: DshClient.RemoteService & { readonly mapAdmin?: DshClient.MapRemote };
  readonly locale: DshClient.Locale;
  effect(callback: () => () => void, label?: string): () => void;
}

export interface WiringOptions {
  /** Build the section component; called once per registration. */
  readonly component: () => unknown;
  /** Build the navigation glyph; defaults to the inlined `plugin/icon.svg`. */
  readonly icon?: () => unknown;
}

/**
 * Install the section entry and the Remote mount.
 *
 * @param ctx - client context providing `slots`, `remote`, and `locale`.
 * @param page - the page instance the entry renders and notifies.
 * @param options - component factory supplied by the React-facing entry.
 * @returns one disposer that withdraws both installs.
 */
export function installSettingsSection(
  ctx: WiringContext,
  page: MapSettingsPage,
  options: WiringOptions,
): () => void {
  const disposeMount = ctx.effect(() => {
    let unmount: (() => Promise<void> | void) | undefined;
    let cancelled = false;
    void ctx.remote
      .$mount(buildClientContribution())
      .then((dispose) => {
        if (cancelled) {
          void dispose();
          return;
        }
        unmount = dispose;
        page.notifyRemoteReady();
      })
      .catch((error: unknown) => {
        page.notifyRemoteFailed(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
      void unmount?.();
    };
  }, 'dsh-map: settings remote mount');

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
    // One line, once per registration. The entry is the only externally visible
    // part of this plugin, so a boot log is the cheapest way to tell "mounted"
    // apart from "silently absent" when reading a Host log.
    console.info('[dsh-map] settings section registered (order %d)', SECTION_ORDER);
    return dispose;
  });

  // The glyph is optional and independently declared, so it waits on its own
  // slot: a composition without icons must not take the entry down with it.
  const disposeIcon = ctx.slots.inject(SECTION_ICON_SLOT, () =>
    ctx.slots.register(
      {
        name: SECTION_ICON_SLOT,
        id: 'dsh-map',
      },
      options.icon ?? (() => createSectionIcon()),
    ),
  );

  return () => {
    disposeIcon();
    disposeSection();
    disposeMount();
  };
}
