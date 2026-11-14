/**
 * Test harness: the section components, built against the real React.
 *
 * `src/client/index.ts` imports React through the bundle's `require` — a host
 * singleton with no Node resolution path — so it cannot be imported by a Node
 * test. This module re-creates the *same* two components against the repository's
 * real `react`, which is what makes the render test meaningful: it exercises the
 * component shapes DSH reconciles, not a stand-in.
 *
 * If the components here and in `index.ts` ever diverge, the render test would
 * pass while the browser stayed blank. `tests/client-page.test.ts` guards that
 * by asserting the source of both.
 */

import { createElement, useEffect, useRef } from 'react';
import { SECTION_ICON_SHAPES } from '../../src/client/wiring.ts';

/** The glyph edge DSH's nav row uses when it omits `size`. */
const DEFAULT_ICON_SIZE = 16;

/** What the section body needs from a page. */
export interface MountablePage {
  mount(): HTMLElement;
  dispose(): void;
}

/**
 * Counters the render test asserts on.
 *
 * A stand-in page rather than the real one, because the real page needs a live
 * Remote and a store; what is under test here is the React seam.
 */
export class FakePage implements MountablePage {
  mounts = 0;
  disposes = 0;
  private root: HTMLElement | undefined;

  mount(): HTMLElement {
    this.mounts += 1;
    const doc = globalThis.document;
    const node = doc.createElement('div');
    node.className = 'dsh-map-root';
    node.textContent = 'fake overview 12 maps';
    this.root = node;
    return node;
  }

  dispose(): void {
    this.disposes += 1;
    this.root?.remove();
    this.root = undefined;
  }
}

/**
 * The section body, mirroring `index.ts`.
 *
 * @param page - whatever will be mounted into the reserved host element.
 * @returns the component DSH registers for `settings.section`.
 */
export function createSectionComponent(
  page: MountablePage,
): () => React.ReactElement {
  return function SettingsSection(): React.ReactElement {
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
  };
}

/**
 * The navigation glyph, mirroring `index.ts`.
 *
 * DSH calls this with `{ size, active }`; returning a DOM node here is what made
 * the panel blank in the browser.
 */
export function SettingsSectionIcon(props: {
  size?: number;
  active?: boolean;
}): React.ReactElement {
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
    createElement('rect', { key: 'plate', width: 64, height: 64, rx: 14, fill: '#0d1b2a' }),
    createElement(
      'g',
      { key: 'grid', stroke: '#3d6fa8', strokeWidth: 1.5, opacity: 0.55 },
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
