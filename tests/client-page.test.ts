import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MapSettingsPage, setTranslator } from '../src/client/settings-page.ts';
import { LOCALES, LOCALE_NAMESPACE } from '../src/client/locales.ts';
import {
  SECTION_ICON_SLOT,
  SECTION_ORDER,
  SECTION_SLOT,
  installSettingsSection,
} from '../src/client/wiring.ts';
import type { MapSettingsPage as Page } from '../src/client/settings-page.ts';

/**
 * Browser-half contract tests.
 *
 * These exist for one specific bug. The first implementation called
 * `ctx.slots.register('settings.section', ...)` before the owner entry had
 * declared that slot. DSH's `SlotCore.register` throws
 * `slot "settings.section" is not declared` in that case — and because the
 * throw happened inside `apply`, the settings navigation entry silently
 * vanished, while every Host-side test stayed green.
 *
 * The stub context below models exactly the two ordering rules that matter:
 *
 * - `register` throws unless the slot is declared;
 * - `inject` defers its callback until the declaration exists.
 *
 * It also models a failing `$mount`, which must not affect the entry.
 */

const root = dirname(dirname(fileURLToPath(import.meta.url)));

interface SlotStub {
  readonly name: string;
  readonly id?: string;
  readonly order?: number;
  readonly locale?: string;
}

interface Harness {
  readonly ctx: DshClient.ClientContext;
  readonly registered: SlotStub[];
  readonly calls: string[];
  readonly mountAttempts: () => number;
  /** Declare a slot after `apply()` already installed the wait. */
  declare(slot: string): void;
  /**
   * Provide the namespace after `apply()` ran, the way DSH's child fiber does.
   *
   * This is the scenario that produced a permanent spinner: `$mount` resolved
   * long before the service existed.
   */
  provideNamespace(remote: DshClient.MapRemote): void;
}

function createHarness(options: {
  preDeclared: readonly string[];
  /** A namespace that is already readable when `apply` runs. */
  remote?: DshClient.MapRemote;
  mountError?: string;
  /** Keep `$mount` pending forever, modelling a stalled mount queue. */
  mountStalls?: boolean;
  /** Delay `$mount` by this many milliseconds. */
  mountDelayMs?: number;
}): Harness {
  const declared = new Set(options.preDeclared);
  const waiters = new Map<string, Array<() => void>>();
  const registered: SlotStub[] = [];
  const calls: string[] = [];
  let mountAttempts = 0;
  let namespace = options.remote;
  const namespaceWaiters: Array<() => void> = [];

  const slots: DshClient.Slots = {
    register(slot: SlotStub, _component: unknown) {
      // Mirrors `SlotCore.register`: no declaration, no registration.
      if (!declared.has(slot.name)) {
        throw new Error(`slot "${slot.name}" is not declared`);
      }
      calls.push(`register:${slot.name}`);
      registered.push(slot);
      return () => {
        calls.push(`unregister:${slot.name}`);
      };
    },
    inject(key, callback) {
      calls.push(`inject:${key}`);
      const run = () => {
        const dispose = callback();
        return typeof dispose === 'function' ? dispose : () => {};
      };
      if (declared.has(key)) {
        const dispose = run();
        return dispose;
      }
      const list = waiters.get(key) ?? [];
      list.push(() => {
        void run();
      });
      waiters.set(key, list);
      return () => {};
    },
  };

  const remote = {
    $mount: async () => {
      mountAttempts += 1;
      calls.push('mount');
      if (options.mountError !== undefined) throw new Error(options.mountError);
      if (options.mountStalls === true) return new Promise<never>(() => {});
      if (options.mountDelayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, options.mountDelayMs));
      }
      return () => {};
    },
    get mapAdmin() {
      return namespace;
    },
  };

  const ctx = {
    slots,
    remote,
    locale: {
      bind: (ns: string) => (key: string) => LOCALES[ns]?.[key] ?? key,
      register: () => () => {},
    },
    effect(callback: () => () => void) {
      return callback();
    },
    inject: (_names: readonly string[], callback: (ctx: unknown) => void) => {
      calls.push(`ctx.inject:${_names.join(',')}`);
      if (namespace !== undefined) {
        callback(ctx);
        return { dispose: async () => {} };
      }
      namespaceWaiters.push(() => {
        callback(ctx);
      });
      return { dispose: async () => {} };
    },
    // The wiring prefers `get`; it must behave like a plain service lookup.
    get: (name: string) => (name === 'remote.mapAdmin' ? namespace : undefined),
  } as unknown as DshClient.ClientContext;

  return {
    ctx,
    registered,
    calls,
    mountAttempts: () => mountAttempts,
    declare(slot) {
      declared.add(slot);
      for (const run of waiters.get(slot) ?? []) run();
      waiters.delete(slot);
    },
    provideNamespace(next) {
      namespace = next;
      // Both paths must fire: the dependency wait and the poll.
      for (const run of namespaceWaiters.splice(0)) run();
    },
  };
}

/** A page over a stub namespace that answers the two calls the page makes on load. */
function stubPage(): {
  page: MapSettingsPage;
  attach: () => () => void;
  settle: () => Promise<void>;
} {
  const page = new MapSettingsPage(() => undefined);
  // The wiring resolves the namespace itself; the page receives it through
  // `attachRemote`, which is exactly the path the browser takes.
  return { page, attach: () => page.attachRemote(stubNamespace()), settle: () => flush() };
}

/** The namespace stub: enough of the Remote for the page's first render. */
function stubNamespace(): DshClient.MapRemote {
  return {
    overview: async () => ({
      ok: true as const,
      value: {
        version: '0.1.0',
        schema: 'dsh-map/base/1',
        root: 'maps',
        mode: 'lite',
        maps: 12,
        entities: 375,
        dyn_actors: 2,
        log_events: 7,
        archived_days: 1,
        health: [],
        tokens: { records: 0, mean: 0, max: 0 },
      },
    }),
    maps: async () => ({ ok: true as const, value: [] }),
  } as unknown as DshClient.MapRemote;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test('the section waits for its slot instead of registering early', () => {
  installDom();
  try {
    // Slot declared by the shell already: registration happens immediately.
    const ready = createHarness({ preDeclared: [SECTION_SLOT] });
    const { page } = stubPage();
    const dispose = installSettingsSection(ready.ctx, page, { component: () => null });

    assert.deepEqual(ready.registered.map((slot) => slot.name), [SECTION_SLOT]);
    assert.equal(ready.registered[0]?.id, 'dsh-map');
    assert.equal(ready.registered[0]?.order, SECTION_ORDER);
    assert.equal(ready.registered[0]?.order, 20);
    assert.equal(ready.registered[0]?.locale, LOCALE_NAMESPACE);
    dispose();

    // Slot NOT declared yet: `apply` must not throw, must not register, and
    // must be waiting through `slots.inject`.
    const late = createHarness({ preDeclared: [] });
    const lateDispose = installSettingsSection(late.ctx, page, { component: () => null });
    assert.equal(late.registered.length, 0, 'must not register before the declaration');
    assert.ok(late.calls.includes(`inject:${SECTION_SLOT}`), 'must wait through slots.inject');

    // The shell mounts later; the entry appears then.
    late.declare(SECTION_SLOT);
    assert.deepEqual(
      late.registered.map((slot) => slot.name),
      [SECTION_SLOT],
    );
    lateDispose();
  } finally {
    restoreDom();
  }
});

test('a failed Remote mount leaves the navigation entry in place', async () => {
  installDom();
  try {
    const harness = createHarness({
      preDeclared: [SECTION_ICON_SLOT, SECTION_SLOT],
      mountError: 'gateway/invocation-unavailable',
    });
    const { page } = stubPage();
    const dispose = installSettingsSection(harness.ctx, page, {
      component: () => null,
      pollMs: 5,
      mountTimeoutMs: 20,
      namespaceTimeoutMs: 40,
    });
    await flush();

    // This is the regression: the entry used to depend on the mount succeeding.
    assert.deepEqual(harness.registered.map((slot) => slot.name).sort(), [SECTION_ICON_SLOT, SECTION_SLOT].sort());
    assert.equal(harness.mountAttempts(), 1);
    dispose();
  } finally {
    restoreDom();
  }
});

test('the page attaches the namespace even when it arrives after the mount', async () => {
  installDom();
  setTranslator((key) => LOCALES.zh?.[key] ?? key);
  try {
    // The exact production ordering: `$mount` resolves first, the namespace is
    // provided later by a child fiber. The old implementation attached only on
    // the mount callback and then sat on "connecting" forever.
    const harness = createHarness({ preDeclared: [SECTION_ICON_SLOT, SECTION_SLOT] });
    const { page } = stubPage();
    const dispose = installSettingsSection(harness.ctx, page, {
      component: () => null,
      pollMs: 5,
      mountTimeoutMs: 50,
      namespaceTimeoutMs: 400,
    });

    page.mount();
    await flush();
    assert.match(pageText(page), /正在连接地图服务/, 'must wait while the namespace is absent');

    harness.provideNamespace(stubNamespace());
    await flush();
    await flush();

    assert.equal(page.stage(), 'namespace-ready');
    assert.match(pageText(page), /地图数/, 'the namespace must reach the page');
    dispose();
    page.dispose();
  } finally {
    restoreDom();
  }
});

test('a namespace that never arrives fails loudly instead of spinning forever', async () => {
  installDom();
  setTranslator((key) => LOCALES.zh?.[key] ?? key);
  try {
    const harness = createHarness({ preDeclared: [SECTION_ICON_SLOT, SECTION_SLOT] });
    const { page } = stubPage();
    const dispose = installSettingsSection(harness.ctx, page, {
      component: () => null,
      pollMs: 5,
      mountTimeoutMs: 10,
      namespaceTimeoutMs: 40,
    });
    page.mount();

    // Past the deadline the page must name the failure, not keep spinning.
    await new Promise((resolve) => setTimeout(resolve, 90));
    const text = pageText(page);
    assert.match(text, /地图服务未连接/, 'the failure must be named');
    assert.match(text, /did not appear/, 'the message must say what timed out');
    dispose();
    page.dispose();
  } finally {
    restoreDom();
  }
});

test('the connecting state reports its stage and elapsed time', async () => {
  installDom();
  setTranslator((key) => LOCALES.zh?.[key] ?? key);
  try {
    const harness = createHarness({ preDeclared: [SECTION_ICON_SLOT, SECTION_SLOT], mountStalls: true });
    const { page } = stubPage();
    const dispose = installSettingsSection(harness.ctx, page, {
      component: () => null,
      pollMs: 5,
      mountTimeoutMs: 10,
      namespaceTimeoutMs: 300,
    });
    page.mount();
    await flush();

    // A bare spinner is untestable for the person looking at it.
    const text = pageText(page);
    assert.match(text, /阶段/, 'the stage must be visible');
    assert.match(text, /已等待/, 'the elapsed time must be visible');

    // The stalled-mount notice appears once the mount deadline passes.
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.match(pageText(page), /端点授权超过/, 'a slow mount must say so');
    dispose();
    page.dispose();
  } finally {
    restoreDom();
  }
});

test('the page renders connecting, failed, and ready states', async () => {
  installDom();
  setTranslator((key) => LOCALES.zh?.[key] ?? key);
  try {
    // Connecting: no namespace yet.
    const connecting = new MapSettingsPage(() => undefined);
    connecting.mount();
    assert.match(pageText(connecting), /正在连接地图服务/);

    // Failed: the Host's reason is shown, plus a retry affordance.
    connecting.notifyRemoteFailed('carrier down');
    assert.match(pageText(connecting), /地图服务未连接/);
    assert.match(pageText(connecting), /carrier down/);
    assert.match(pageText(connecting), /重新检测/);
    connecting.dispose();

    // Ready: the namespace arrives the way the wiring delivers it.
    const { page, attach, settle } = stubPage();
    page.mount();
    attach();
    await settle();
    assert.match(pageText(page), /地图数/);
    assert.match(pageText(page), /概览/);
    // The mode switch belongs to the tab bar, so it is visible when ready.
    assert.match(pageText(page), /轻量/);
    page.dispose();
  } finally {
    restoreDom();
  }
});

test('a withdrawn namespace returns the page to connecting', async () => {
  installDom();
  setTranslator((key) => LOCALES.zh?.[key] ?? key);
  try {
    const { page, attach } = stubPage();
    page.mount();
    const detach = attach();
    await flush();
    assert.match(pageText(page), /地图数/);

    // The namespace can disappear when the Host unmounts it; calling into a
    // withdrawn service would throw, so the page must step back.
    detach();
    assert.match(pageText(page), /正在连接地图服务/);
    page.dispose();
  } finally {
    restoreDom();
  }
});

test('the display mode selects which tabs are visible', async () => {
  installDom();
  setTranslator((key) => LOCALES.zh?.[key] ?? key);
  try {
    const { page, attach } = stubPage();
    page.mount();
    attach();
    await flush();

    // Lite is the default: overview and maps only.
    assert.match(pageText(page), /轻量/, 'the mode switch must be visible');
    assert.equal(/导入/.test(pageText(page)), false, 'lite must not show the import tab');

    // The switch is a real button in the tab bar.
    page.setModeForTest('advanced');
    const advanced = pageText(page);
    assert.match(advanced, /导入/, 'advanced must reveal the import tab');
    assert.match(advanced, /冲突/, 'advanced must reveal the rollback tab');
    assert.match(advanced, /诊断/, 'advanced must reveal the diagnostics tab');

    page.setModeForTest('lite');
    assert.equal(/导入/.test(pageText(page)), false, 'switching back must hide them again');
    page.dispose();
  } finally {
    restoreDom();
  }
});

test('every translation key used by the browser half exists in both dictionaries', async () => {
  const used = new Set<string>();
  const files = await Promise.all(
    ['index.ts', 'settings-page.ts', 'wiring.ts'].map((name) =>
      readFile(join(root, 'src', 'client', name), 'utf8'),
    ),
  );
  for (const source of files) {
    for (const match of source.matchAll(/\bt\(\s*'([^']+)'\s*\)/g)) used.add(match[1]!);
    // `label: () => ctx.locale.bind(ns)('nav')` reads the nav label directly.
    for (const match of source.matchAll(/bind\(LOCALE_NAMESPACE\)\('([^']+)'\)/g)) {
      used.add(match[1]!);
    }
  }

  assert.ok(used.size > 20, 'the key extractor must find the page copy');
  for (const locale of ['zh', 'en'] as const) {
    const dict = LOCALES[locale] as Record<string, string>;
    for (const key of used) {
      assert.equal(typeof dict[key], 'string', `${locale} is missing "${key}"`);
    }
  }
});

// --- minimal DOM shim ------------------------------------------------------

type DomSnapshot = { document: unknown };

let snapshot: DomSnapshot | undefined;

/** Just enough DOM for `el()`/`clear()`; the page uses nothing else. */
function installDom(): void {
  const globalAny = globalThis as Record<string, unknown>;
  snapshot = { document: globalAny.document };
  globalAny.document = {
    createElement: (tag: string) => createNode(tag, globalAny.document as never),
    createTextNode: (text: string) => ({ nodeType: 3, textContent: text, children: [] }),
    getElementById: () => null,
    head: createNode('head', null),
  };
}

function restoreDom(): void {
  const globalAny = globalThis as Record<string, unknown>;
  if (snapshot?.document === undefined) delete globalAny.document;
  else globalAny.document = snapshot.document;
  snapshot = undefined;
}

interface StubNode {
  nodeType: number;
  tagName?: string;
  textContent: string;
  className?: string;
  title?: string;
  id?: string;
  placeholder?: string;
  parentNode: StubNode | null;
  firstChild: StubNode | null;
  children: StubNode[];
  style: Record<string, unknown>;
  append(...nodes: StubNode[]): void;
  removeChild(child: StubNode): void;
  remove(): void;
  replaceChildren(): void;
  addEventListener(): void;
  setAttribute(): void;
  querySelector(): null;
}

function createNode(tag: string, doc: unknown): StubNode {
  const node: StubNode = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    textContent: '',
    parentNode: null,
    firstChild: null,
    children: [],
    style: {},
    append(...nodes) {
      for (const child of nodes) {
        child.parentNode = node;
        node.children.push(child);
        node.firstChild ??= child;
      }
      node.firstChild = node.children[0] ?? null;
    },
    removeChild(child) {
      const index = node.children.indexOf(child);
      if (index >= 0) node.children.splice(index, 1);
      child.parentNode = null;
      node.firstChild = node.children[0] ?? null;
    },
    remove() {
      if (node.parentNode === null) return;
      const index = node.parentNode.children.indexOf(node);
      if (index >= 0) node.parentNode.children.splice(index, 1);
      node.parentNode.firstChild = node.parentNode.children[0] ?? null;
      node.parentNode = null;
    },
    replaceChildren() {
      for (const child of node.children) child.parentNode = null;
      node.children = [];
      node.firstChild = null;
    },
    addEventListener() {},
    setAttribute() {},
    querySelector() {
      void doc;
      return null;
    },
  };
  return node;
}

/** Flatten the stub tree into the text the user would read. */
function pageText(page: Page): string {
  const rootNode = (page as unknown as { root: StubNode }).root;
  const parts: string[] = [];
  const walk = (node: StubNode): void => {
    if (node.nodeType === 3) {
      parts.push(node.textContent);
      return;
    }
    if (typeof node.textContent === 'string' && node.textContent.length > 0) {
      parts.push(node.textContent);
    }
    for (const child of node.children) walk(child);
  };
  walk(rootNode);
  return parts.join(' ');
}
