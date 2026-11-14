import { createElement, useEffect, useRef } from 'react';
import { MapSettingsPage, setTranslator } from './settings-page.ts';
import { installSettingsSection } from './wiring.ts';
import { LOCALE_NAMESPACE, LOCALES } from './locales.ts';

/**
 * Browser entry for the dsh-map settings section.
 *
 * DSH materializes this bundle from its `window.__ModuleLoader__.load` factory
 * when the Plugins/Settings UI first needs the section. This module owns the
 * React-shaped component and nothing else: the registration ordering that the
 * section depends on lives in `wiring.ts`, where it is testable without React.
 */

export const inject = ['slots', 'remote', 'locale'];

export function apply(ctx: DshClient.ClientContext): () => void {
  // One page for the plugin lifetime. The Remote getter is lazy, so the page is
  // renderable before `$mount` resolves and reports "connecting" until the
  // namespace appears.
  const page = new MapSettingsPage(() => ctx.remote.mapAdmin);
  setTranslator(ctx.locale.bind(LOCALE_NAMESPACE));
  const disposeLocale = ctx.locale.register(LOCALE_NAMESPACE, LOCALES);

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

  const disposeSection = installSettingsSection(ctx, page, {
    component: () => SettingsSection,
  });

  return () => {
    disposeSection();
    disposeLocale();
  };
}
