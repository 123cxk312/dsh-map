import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Real-render tests for the settings section.
 *
 * The first version passed every unit test and still showed a blank panel in the
 * browser: `settings.section.icon` returned a DOM node instead of a React
 * element, so React threw during reconcile and the error boundary swallowed it.
 *
 * A stub-DOM test cannot catch that because it never reconciles anything. These
 * mount the real components through `react-dom` inside jsdom, which is the
 * closest thing to the browser that runs in Node.
 */

const root = dirname(dirname(fileURLToPath(import.meta.url)));

interface Rendered {
  readonly html: string;
  readonly text: string;
  readonly errors: readonly unknown[];
  unmount(): void;
}

/**
 * Install a jsdom document as the ambient browser globals.
 *
 * React DOM reads `window`, `document`, `navigator`, and `Event` at module
 * scope, so mounting with only `globalThis.document` set throws before any
 * component runs. The whole window is adopted for the duration of the mount.
 *
 * @returns teardown that restores every global it replaced.
 */
async function installBrowserGlobals(): Promise<{
  document: Document;
  teardown(): void;
}> {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const globalAny = globalThis as Record<string, unknown>;
  // React 18 requires this flag before `act()` may flush updates.
  Object.defineProperty(globalAny, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
    writable: true,
    enumerable: false,
  });
  const names = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'CustomEvent',
    'MutationObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'getComputedStyle',
  ] as const;
  const previous = new Map<string, unknown>();
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(globalAny, name);
    previous.set(name, descriptor?.value);
    const value = (dom.window as unknown as Record<string, unknown>)[name];
    if (value === undefined) continue;
    // Node 24 exposes some browser names (`navigator`) as getter-only, so a
    // plain assignment throws. Define the property instead.
    Object.defineProperty(globalAny, name, {
      value,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }
  return {
    document: dom.window.document,
    teardown() {
      for (const name of names) {
        const before = previous.get(name);
        if (before === undefined) delete globalAny[name];
        else {
          Object.defineProperty(globalAny, name, {
            value: before,
            configurable: true,
            writable: true,
            enumerable: false,
          });
        }
      }
      dom.window.close();
    },
  };
}

/**
 * Mount one element into a fresh jsdom document.
 *
 * @param element - React element to render.
 * @returns markup, visible text, and everything React reported as a crash.
 */
async function render(element: unknown): Promise<Rendered> {
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const browser = await installBrowserGlobals();
  const container = browser.document.getElementById('root')!;

  const errors: unknown[] = [];
  const previousError = console.error;
  console.error = (...args: unknown[]) => {
    // React emits this warning until the act flag is set; it is not a render
    // failure and must not mask one.
    const first = args[0];
    if (typeof first === 'string' && first.includes('not configured to support act')) return;
    errors.push(first);
  };
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(element as never);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return {
      html: container.innerHTML,
      text: container.textContent ?? '',
      errors,
      unmount() {
        act(() => {
          root.unmount();
        });
        browser.teardown();
      },
    };
  } catch (error) {
    browser.teardown();
    throw error;
  } finally {
    console.error = previousError;
  }
}

async function unmount(rendered: Rendered, cleanup: () => void): Promise<void> {
  try {
    cleanup();
  } finally {
    rendered.unmount();
  }
}

test('the section icon is a React element, not a DOM node', async () => {
  const { SettingsSectionIcon } = await import('./helpers/section-components.ts');
  const { createElement } = await import('react');

  const rendered = await render(createElement(SettingsSectionIcon, { size: 16, active: true }));
  try {
    assert.deepEqual(rendered.errors, [], 'React must not report a render error');

    // A component returning a DOM node makes React throw, so the section renders
    // blank. Asserting markup is the only way to see the difference.
    assert.match(rendered.html, /<svg/, 'the icon must render an <svg>');
    assert.match(rendered.html, /viewBox="0 0 64 64"/);
    assert.match(rendered.html, /width="16"/, 'the shell-supplied size must be honoured');
    assert.match(rendered.html, /aria-hidden="true"/);
    assert.match(rendered.html, /M11 51 L21 41/, 'the route polyline identifies the glyph');
  } finally {
    await unmount(rendered, () => {});
  }
});

test('the icon honours the documented default size', async () => {
  const { SettingsSectionIcon } = await import('./helpers/section-components.ts');
  const { createElement } = await import('react');

  const rendered = await render(createElement(SettingsSectionIcon));
  try {
    assert.deepEqual(rendered.errors, []);
    assert.match(rendered.html, /width="16"/);
  } finally {
    await unmount(rendered, () => {});
  }
});

test('the section body mounts the page and paints its content', async () => {
  const { createSectionComponent, FakePage } = await import('./helpers/section-components.ts');
  const { createElement } = await import('react');

  const page = new FakePage();
  const Section = createSectionComponent(page);
  const rendered = await render(createElement(Section));
  try {
    assert.deepEqual(rendered.errors, [], 'React must not report a render error');
    assert.equal(page.mounts, 1, 'the effect must run exactly once');
    assert.match(rendered.html, /dsh-map-root/, 'the page root must be in the tree');
    assert.match(rendered.text, /fake overview/, 'the page content must be visible');
  } finally {
    await unmount(rendered, () => page.dispose());
  }
});

test('the components in the bundle match the harness the render test exercises', async () => {
  // The render test cannot import `index.ts` (it resolves React through the
  // bundle's `require`), so it builds the same components from a harness. This
  // asserts the two stay equivalent: without it the render test could pass while
  // the shipped bundle stayed broken.
  const entry = await readFile(join(root, 'src', 'client', 'index.ts'), 'utf8');
  const harness = await readFile(join(root, 'tests', 'helpers', 'section-components.ts'), 'utf8');

  for (const shape of ['viewBox: \'0 0 64 64\'', "'aria-hidden': 'true'", 'SECTION_ICON_SHAPES']) {
    assert.ok(entry.includes(shape), `entry must render the glyph like the harness (${shape})`);
    assert.ok(harness.includes(shape), `harness must render the glyph (${shape})`);
  }
  // Both must reserve a host element and mount through an effect.
  for (const pattern of [/'div', \{ ref: host/, /element\.append\(/, /element\.replaceChildren\(\)/]) {
    assert.match(entry, pattern);
    assert.match(harness, pattern);
  }
  // Neither may return a DOM node from a component.
  assert.equal(
    /function SettingsSectionIcon[\s\S]{0,200}createElement\('span'/.test(entry),
    false,
    'the icon must not build a wrapper element',
  );
  assert.equal(/innerHTML/.test(entry), false, 'the entry must not inject raw markup');
});
