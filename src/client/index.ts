import { createElement, useEffect, useRef } from 'react';
import type { ReactElement } from 'react';
import { MapSettingsPage, setTranslator } from './settings-page.ts';
import { SECTION_ICON_SHAPES, installSettingsSection } from './wiring.ts';
import { LOCALE_NAMESPACE, LOCALES } from './locales.ts';

/**
 * Browser entry for the dsh-map settings section.
 *
 * This module owns the React-shaped surface; every ordering rule lives in
 * `wiring.ts`, where it is testable without React.
 *
 * Both slot contributions must be **React components**. DSH reconciles them
 * through its own renderer, so returning a DOM node throws during reconcile and
 * the section renders blank — which is exactly how the first version failed.
 */

export const inject = ['slots', 'remote', 'locale'];

/** The nav row's requested glyph edge, used when the shell omits `size`. */
const DEFAULT_ICON_SIZE = 16;

export function apply(ctx: DshClient.ClientContext): () => void {
  // One page for the plugin lifetime. The Remote is handed over by the wiring
  // once `remote.mapAdmin` exists, so the page is renderable before that.
  const page = new MapSettingsPage(() => ctx.remote.mapAdmin);
  setTranslator(ctx.locale.bind(LOCALE_NAMESPACE));
  const disposeLocale = ctx.locale.register(LOCALE_NAMESPACE, LOCALES);

  const disposeSection = installSettingsSection(ctx, page, {
    component: () => SettingsSection,
    icon: () => SettingsSectionIcon,
  });

  return () => {
    disposeSection();
    disposeLocale();
  };

  /**
   * The section body.
   *
   * The page builds its own DOM tree, so this component only reserves a host
   * element and hands it over. The effect is idempotent: mounting twice would
   * duplicate every row, and React may run an effect twice.
   */
  function SettingsSection(): ReactElement {
    const host = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
      const element = host.current;
      if (element === null) return undefined;
      element.append(page.mount());
      return () => {
        page.dispose();
        element.replaceChildren();
      };
    }, []);
    return createElement('div', { ref: host, className: 'dsh-map-host' });
  }
}

/**
 * The navigation glyph.
 *
 * DSH renders this inline in the settings nav row and supplies `size` and
 * `active`. It must be a React element: a DOM node is rejected during
 * reconcile, which silently blanks the whole section.
 */
export function SettingsSectionIcon(props: { size?: number; active?: boolean }): ReactElement {
  const size = typeof props.size === 'number' && props.size > 0 ? props.size : DEFAULT_ICON_SIZE;
  const shapes = SECTION_ICON_SHAPES;
  return createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 64 64',
      fill: 'none',
      xmlns: 'http://www.w3.org/2000/svg',
      'aria-hidden': 'true',
      style: { flex: 'none' },
    },
    createElement('rect', {
      key: 'plate',
      width: 64,
      height: 64,
      rx: 14,
      fill: '#0d1b2a',
    }),
    createElement(
      'g',
      {
        key: 'grid',
        stroke: '#3d6fa8',
        strokeWidth: 1.5,
        opacity: 0.55,
      },
      shapes.grid.map((d, index) => createElement('path', { key: `grid-${String(index)}`, d })),
    ),
    createElement('path', {
      key: 'route',
      d: shapes.route,
      stroke: '#ffd166',
      strokeWidth: 4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
    createElement('circle', {
      key: 'start',
      cx: shapes.start.x,
      cy: shapes.start.y,
      r: shapes.start.r,
      fill: '#2ecc71',
    }),
    createElement('path', { key: 'goal', d: shapes.goal, fill: '#ff5a5f' }),
    createElement('rect', {
      key: 'pole',
      x: shapes.pole.x,
      y: shapes.pole.y,
      width: shapes.pole.width,
      height: shapes.pole.height,
      rx: shapes.pole.rx,
      fill: '#e8ecf1',
    }),
  );
}
