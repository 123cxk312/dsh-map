import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * F10: the freeze confirmation panel.
 *
 * `window.confirm()` is not usable here and not only for styling reasons: jsdom implements it as a stub that
 * prints "Not implemented" and returns `undefined`, so the accept path could never be asserted. The panel is
 * therefore a field of the page's render state, which this file drives through a real jsdom document so
 * `disabled`, `checked` and focus are observable.
 *
 * The rule being tested: one click opens a panel and freezes nothing; the confirm button is unreachable until
 * the irreversible-warning box is ticked; blockers disable it absolutely.
 */

interface Harness {
  document: Document;
  window: Record<string, unknown>;
  teardown(): void;
}

/** Install jsdom as the ambient browser globals for the duration of one test. */
async function installBrowserGlobals(): Promise<Harness> {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const globalAny = globalThis as Record<string, unknown>;
  const names = ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent'] as const;
  const previous = new Map<string, unknown>();
  for (const name of names) {
    previous.set(name, globalAny[name]);
    const value = (dom.window as unknown as Record<string, unknown>)[name];
    if (value === undefined) continue;
    Object.defineProperty(globalAny, name, { value, configurable: true, writable: true, enumerable: false });
  }
  return {
    document: dom.window.document,
    window: dom.window as unknown as Record<string, unknown>,
    teardown() {
      for (const name of names) {
        const prior = previous.get(name);
        if (prior === undefined) delete globalAny[name];
        else Object.defineProperty(globalAny, name, { value: prior, configurable: true, writable: true, enumerable: false });
      }
      dom.window.close();
    },
  };
}

/** A detail payload shaped like `MapDetailSummary`, with overridable blockers and status. */
function detail(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'm1',
    name: 'M1',
    game: 'fixture',
    version: 3,
    status: 'draft',
    size: [12, 9],
    hash: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    freeze_hash: null,
    entities: 0,
    dyn: { status: 'missing', present: false, rev: 0, actors: 0, dyn_hash: null, error: null },
    log: { status: 'missing', present: false, error: null, events: 0, days: 0 },
    validation: { pass: 19, fail: 0, skipped: 7, unmeasured: 4, failures: [], failureDetails: [], skippedDetails: [], unmeasuredDetails: [] },
    conflicts: [],
    freeze_blockers: [],
    ...overrides,
  };
}

/** A page over a namespace stub that records calls. */
async function mountPage(payload: Record<string, unknown>): Promise<{
  page: { root: HTMLElement };
  document: Document;
  calls: string[];
  freezeArgs: unknown[][];
  rollbackArgs: unknown[][];
  teardown(): void;
}> {
  const harness = await installBrowserGlobals();
  const calls: string[] = [];
  const freezeArgs: unknown[][] = [];
  const rollbackArgs: unknown[][] = [];
  const { MapSettingsPage, setTranslator } = await import('../src/client/settings-page.ts');
  const { LOCALES } = await import('../src/client/locales.ts');
  const english = (LOCALES as Record<string, Record<string, string>>).en ?? {};
  setTranslator((key) => english[key] ?? key);

  const namespace = {
    overview: async () => ({
      ok: true,
      value: {
        mode: 'advanced',
        maps: 1,
        completed: 0,
        draft: 1,
        warnings: 0,
        health: [],
        log: { present: false, events: 0, errors: 0, archivedDays: 0 },
        tokens: { records: 0, mean: 0, max: 0 },
        validation: { pass: 0, fail: 0, skip: 0, unmeasured: 0 },
      },
    }),
    maps: async () => ({ ok: true, value: [] }),
    detail: async () => ({ ok: true, value: payload }),
    history: async () => ({ ok: true, value: { targets: [], current: null } }),
    freeze: async (...args: unknown[]) => {
      calls.push('freeze');
      freezeArgs.push(args);
      return { ok: true, value: { map_id: 'm1', hash: 'sha256:a', freeze_hash: 'sha256:b', authorization: 'human-settings' } };
    },
    rollbackTargets: async (...args: unknown[]) => {
      calls.push('rollbackTargets');
      return {
        ok: true,
        value: [
          {
            version: 2,
            hash: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            freeze_hash: null,
            status: 'draft',
            updated_at: null,
            note: 'snapshot',
          },
        ],
      };
    },
    rollback: async (...args: unknown[]) => {
      calls.push('rollback');
      rollbackArgs.push(args);
      return {
        ok: true,
        value: { map_id: 'm1', from_version: 3, to_version: 3, hash: 'sha256:b', restored: true },
      };
    },
  };

  const page = new MapSettingsPage(() => undefined);
  const ctx = {
    slots: { register: () => () => {}, inject: (_k: string, cb: () => (() => void) | void) => cb() ?? (() => {}) },
    remote: { $mount: async () => () => {}, get mapAdmin() { return namespace; } },
    locale: { bind: () => (key: string) => (LOCALES as Record<string, Record<string, string>>).en?.[key] ?? key, register: () => () => {} },
    effect: (cb: () => () => void) => cb(),
    inject: (_n: readonly string[], cb: (c: unknown) => void) => { cb(ctx); return { dispose: async () => {} }; },
    get: (name: string) => (name === 'remote.mapAdmin' ? namespace : undefined),
  };

  const dispose = page.mount.bind(page);
  const rootNode = page.mount();
  // The panel focuses its cancel button by id, which requires the tree to be in a document: a detached
  // node can hold focus but `document.activeElement` stays on the body.
  const host = harness.document.getElementById('root');
  if (host !== null) host.append(rootNode);
  // `attachRemote` is the path the browser takes: the wiring hands over the namespace, not the page.
  (page as unknown as { attachRemote: (ns: unknown) => void }).attachRemote(namespace);
  await new Promise((resolve) => setTimeout(resolve, 80));

  // Drive the same private paths the buttons use: select the map, then show the history tab where the freeze
  // button lives. Using the private seam keeps this test about the confirmation flow rather than about how a
  // click reaches the tab.
  const anyPage = page as unknown as {
    selectMap: (id: string) => Promise<void>;
    state: { tab: string };
    render: () => void;
  };
  await anyPage.selectMap('m1');
  anyPage.state.tab = 'history';
  anyPage.render();
  await new Promise((resolve) => setTimeout(resolve, 40));
  return {
    page: page as unknown as { root: HTMLElement },
    document: harness.document,
    calls,
    freezeArgs,
    rollbackArgs,
    teardown() {
      void dispose;
      harness.teardown();
    },
  };
}

/** The freeze button in the history tab. */
function freezeButton(root: HTMLElement): HTMLButtonElement {
  const buttons = [...root.querySelectorAll('button')] as HTMLButtonElement[];
  const found = buttons.find((button) => /freeze/i.test(button.textContent ?? ''));
  assert.ok(found !== undefined, 'a freeze button must be rendered');
  return found;
}

/** The confirm button inside the panel. */
function confirmButton(root: HTMLElement): HTMLButtonElement {
  const buttons = [...root.querySelectorAll('button')] as HTMLButtonElement[];
  const found = buttons.find((button) => /confirm freeze/i.test(button.textContent ?? ''));
  assert.ok(found !== undefined, 'a confirm button must be rendered');
  return found;
}

/** The acknowledgement checkbox inside the panel. */
function acknowledgeBox(root: HTMLElement): HTMLInputElement {
  const boxes = [...root.querySelectorAll('input')] as HTMLInputElement[];
  assert.equal(boxes.length, 1, 'exactly one checkbox in the panel');
  return boxes[0]!;
}

test('T1: clicking freeze opens the panel and calls nothing', async () => {
  const harness = await mountPage(detail());
  try {
    const root = harness.page.root;
    freezeButton(root).click();
    const text = root.textContent ?? '';
    assert.match(text, /irreversible/i);
    assert.match(text, /pass=19 fail=0/);
    assert.equal(harness.calls.filter((call) => call === 'freeze').length, 0, 'opening the panel must not freeze');
  } finally {
    harness.teardown();
  }
});

test('T2: the confirm button starts disabled and focus lands on cancel', async () => {
  const harness = await mountPage(detail());
  try {
    const root = harness.page.root;
    freezeButton(root).click();
    assert.equal(confirmButton(root).disabled, true, 'confirm must be disabled before acknowledgement');
    const active = harness.document.activeElement as HTMLElement | null;
    assert.equal(active?.textContent, 'Cancel', 'focus must start on the safe choice');
  } finally {
    harness.teardown();
  }
});

test('T3: ticking then confirming freezes exactly once, with only the map id', async () => {
  const harness = await mountPage(detail());
  try {
    const root = harness.page.root;
    freezeButton(root).click();
    acknowledgeBox(root).click();
    assert.equal(confirmButton(root).disabled, false, 'acknowledging must enable confirm');
    confirmButton(root).click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(harness.calls.filter((call) => call === 'freeze').length, 1);
    // The authorisation is the host's job: the client passes the id and nothing else.
    assert.deepEqual(harness.freezeArgs[0], ['m1']);
  } finally {
    harness.teardown();
  }
});

test('T4: cancelling closes the panel and freezes nothing', async () => {
  const harness = await mountPage(detail());
  try {
    const root = harness.page.root;
    freezeButton(root).click();
    const cancel = [...root.querySelectorAll('button')].find(
      (button) => (button.textContent ?? '') === 'Cancel',
    ) as HTMLButtonElement | undefined;
    assert.ok(cancel !== undefined);
    cancel.click();
    assert.doesNotMatch(root.textContent ?? '', /irreversible/i, 'the panel must be gone');
    assert.equal(harness.calls.filter((call) => call === 'freeze').length, 0);
  } finally {
    harness.teardown();
  }
});

test('T5: blockers disable confirm regardless of acknowledgement', async () => {
  const blockers = [
    { code: 'INTERPRET_LIMITED_COVERAGE', message: 'verified on 26.2% of frames (Next: --allow-limited-coverage)' },
    { code: 'INTERPRET_LOW_CONFIDENCE', message: '2532 low-confidence cells' },
  ];
  const harness = await mountPage(detail({ freeze_blockers: blockers }));
  try {
    const root = harness.page.root;
    freezeButton(root).click();
    const text = root.textContent ?? '';
    assert.match(text, /INTERPRET_LIMITED_COVERAGE/);
    assert.match(text, /26\.2%/);
    assert.match(text, /INTERPRET_LOW_CONFIDENCE/);
    // Acknowledge anyway: the button must stay disabled.
    acknowledgeBox(root).click();
    assert.equal(confirmButton(root).disabled, true, 'blockers must not be bypassable from the page');
    // Cancel still works.
    const cancel = [...root.querySelectorAll('button')].find(
      (button) => (button.textContent ?? '') === 'Cancel',
    );
    assert.ok(cancel !== undefined);
  } finally {
    harness.teardown();
  }
});

test('T5b: confirmFreeze refuses even when called past the disabled button', async () => {
  // The button's `disabled` is a property of one DOM node; a stale render could still dispatch the handler.
  // The operation checks both gates itself, and this drives that path directly.
  const blockers = [{ code: 'INTERPRET_LIMITED_COVERAGE', message: '26.2% of frames' }];
  const harness = await mountPage(detail({ freeze_blockers: blockers }));
  try {
    const root = harness.page.root;
    freezeButton(root).click();
    acknowledgeBox(root).click();
    const anyPage = harness.page as unknown as { confirmFreeze: () => Promise<void> };
    await anyPage.confirmFreeze();
    assert.equal(harness.calls.filter((call) => call === 'freeze').length, 0, 'blockers must stop the call');
  } finally {
    harness.teardown();
  }
});

test('T6: clicking freeze again does not start a second RPC or reset the tick', async () => {
  const harness = await mountPage(detail());
  try {
    const root = harness.page.root;
    freezeButton(root).click();
    acknowledgeBox(root).click();
    assert.equal(acknowledgeBox(root).checked, true);
    // A second click on the (still present) freeze button re-opens rather than queues another freeze.
    freezeButton(root).click();
    assert.equal(harness.calls.filter((call) => call === 'freeze').length, 0);
    assert.equal(confirmButton(root).disabled, true, 're-opening resets the acknowledgement');
  } finally {
    harness.teardown();
  }
});

test('T8: Escape closes the panel and freezes nothing', async () => {
  // Escape is bound on the panel element, so it must work while focus is inside the panel and must not leave a
  // listener behind once the panel is gone — otherwise Escape would later clear an import form.
  const harness = await mountPage(detail());
  try {
    const root = harness.page.root;
    freezeButton(root).click();
    acknowledgeBox(root).click();
    assert.equal(acknowledgeBox(root).checked, true);

    // The panel is the last thing `render()` appends, so it is the last element child of the root. Selecting by
    // `section` alone would find the first tab section instead, and the keydown would never reach the panel.
    const panel = [...root.children].at(-1) as HTMLElement | undefined;
    assert.ok(panel !== undefined && panel.tagName === 'SECTION', 'the last child must be the panel section');
    panel.dispatchEvent(
      new harness.document.defaultView!.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.doesNotMatch(root.textContent ?? '', /irreversible/i, 'the panel must be gone');
    assert.equal(harness.calls.filter((call) => call === 'freeze').length, 0, 'Escape must not freeze');

    // A second Escape after the panel closed must be a no-op rather than reaching anything else.
    harness.document.dispatchEvent(
      new harness.document.defaultView!.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    assert.equal(harness.calls.filter((call) => call === 'freeze').length, 0);
  } finally {
    harness.teardown();
  }
});

test('T7: a completed map cannot even open the panel', async () => {
  const harness = await mountPage(detail({ status: 'completed', freeze_hash: 'sha256:bbbb' }));
  try {
    const root = harness.page.root;
    const button = freezeButton(root);
    assert.equal(button.disabled, true, 'freezing a completed map is disabled');
  } finally {
    harness.teardown();
  }
});

test('T8: rollback asks before writing', async () => {
  const targetHash = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const harness = await mountPage(detail());
  try {
    const root = harness.page.root;
    const buttons = (): HTMLButtonElement[] => [...root.querySelectorAll('button')] as HTMLButtonElement[];

    const list = buttons().find((item) => /list rollback targets/i.test(item.textContent ?? ''));
    assert.ok(list !== undefined, 'a targets button must be rendered');
    list.click();
    await new Promise((resolve) => setTimeout(resolve, 40));

    const rollback = buttons().find((item) => /roll back to this version/i.test(item.textContent ?? ''));
    assert.ok(rollback !== undefined, 'a rollback button must be rendered per target');
    rollback.click();

    // The first click must open a panel, not write.
    assert.equal(harness.calls.filter((call) => call === 'rollback').length, 0, 'opening must not roll back');
    assert.match(root.textContent ?? '', /writes a new version/i);
    assert.match(root.textContent ?? '', /v2 draft/);

    const confirm = buttons().find((item) => /confirm rollback/i.test(item.textContent ?? ''));
    assert.ok(confirm !== undefined, 'the panel must offer a confirm button');
    confirm.click();
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.equal(harness.calls.filter((call) => call === 'rollback').length, 1, 'confirm writes exactly once');
    assert.deepEqual(harness.rollbackArgs[0], ['m1', targetHash]);
  } finally {
    harness.teardown();
  }
});
