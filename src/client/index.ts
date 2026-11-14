import { createElement, useEffect, useRef } from 'react';
import { MapSettingsPage } from './settings-page.ts';
import { buildClientContribution } from '../host/admin-descriptors.ts';

/**
 * Browser entry for the dsh-map settings section.
 *
 * DSH materializes this bundle from its `window.__ModuleLoader__.load` factory
 * when the Plugins/Settings UI first needs the section. Two things happen in
 * `apply`:
 *
 * 1. The Remote descriptors are mounted on `ctx.remote`. The consumer declares
 *    what it will call — that is what `$mount` performs — and the resulting
 *    `remote.mapAdmin` namespace holds the live methods.
 * 2. Once `remote.mapAdmin` is available, the `settings.section` entry is
 *    registered. It cannot register earlier: the page's first render reads the
 *    namespace synchronously.
 *
 * The section is a plain function component. DSH's slot renderer is React, so
 * the component is React-shaped, while the page body itself stays DOM-only.
 */

export const inject = ['slots', 'remote'];

export function apply(ctx: DshClient.ClientContext): () => void {
  // Mount the contribution for the plugin's lifetime. `$mount` resolves once
  // every descriptor is installed and returns the matching unmount handle.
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
      console.warn(
        `[dsh-map] settings Remote unavailable: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });

  // The namespace is its own service (`remote.mapAdmin`); the section follows
  // its lifetime so the page never renders against a withdrawn namespace.
  const sectionFiber = ctx.inject(['remote.mapAdmin'], (namespaceCtx) => {
    const remote = namespaceCtx.remote.mapAdmin;
    if (remote === undefined) return;
    const page = new MapSettingsPage(remote);

    const SettingsSection = (): unknown => {
      const host = useRef<HTMLDivElement | null>(null);
      useEffect(() => {
        if (host.current === null) return undefined;
        const node = page.mount();
        host.current.append(node);
        return () => {
          page.dispose();
          node.remove();
        };
      }, []);
      return createElement('div', { ref: host });
    };

    return namespaceCtx.slots.register(
      {
        name: 'settings.section',
        id: 'dsh-map',
        order: 40,
        label: () => '地图',
        locale: 'dshMap',
      },
      SettingsSection,
    );
  });

  return () => {
    cancelled = true;
    void sectionFiber?.dispose();
    void unmount?.();
  };
}
