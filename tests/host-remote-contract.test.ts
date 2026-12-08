import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAP_ADMIN_NAMESPACE,
  MAP_ADMIN_PACKAGE,
  MAP_ADMIN_SERVICE_KEY,
  REMOTE_DESCRIPTORS,
  REMOTE_METHODS,
  buildClientContribution,
  buildContribution,
} from '../src/host/admin-descriptors.ts';
import { createMapAdminService } from '../src/host/admin-remote.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

/**
 * Contract tests for the Remote registration.
 *
 * `@deepseek-ai/dsh-typert-registry` is not a dependency of this repository,
 * so the registry's acceptance rules are mirrored here instead of imported:
 * exactly the checks that run inside `TypertRegistry.register` and
 * `DescriptorStore.validate`, taken from the shipped implementation.
 *
 * A descriptor set that satisfies these is accepted by a running Host; the
 * end-to-end boot check covers everything runtime-only (service resolution,
 * binding validation, dispatch).
 */

/** `validateWireName`: RPC endpoint segment characters. */
const WIRE_NAME = /^[A-Za-z0-9_$.-]+$/;

function validateWireName(subject: string, value: string): void {
  assert.equal(typeof value, 'string', `${subject} must be a string`);
  assert.notEqual(value, '.', `${subject} may not be "."`);
  assert.notEqual(value, '..', `${subject} may not be ".."`);
  assert.match(value, WIRE_NAME, `${subject} may only contain RPC segment characters`);
}

/** `validateNonempty`: nonempty only. Invocation ids contain "#" by design. */
function validateNonempty(subject: string, value: string): void {
  assert.equal(typeof value, 'string', `${subject} must be a string`);
  assert.ok(value.length > 0, `${subject} must be nonempty`);
}

/** `validateSegment`: nonempty and must not contain "#". */
function validateSegment(subject: string, value: string): void {
  assert.equal(typeof value, 'string', `${subject} must be a string`);
  assert.ok(value.length > 0, `${subject} must be nonempty`);
  assert.equal(value.includes('#'), false, `${subject} may not contain "#"`);
}

/** `validateCodec`: `src-json` passes, otherwise a nonempty type symbol and a factory. */
function validateCodec(codec: { mode?: string; typeSymbol?: string; create?: unknown }, subject: string): void {
  if (codec.mode === 'src-json') return;
  assert.equal(typeof codec.typeSymbol, 'string', `${subject} needs a type symbol`);
  assert.ok((codec.typeSymbol ?? '').length > 0, `${subject} type symbol must be nonempty`);
  assert.equal(typeof codec.create, 'function', `${subject} strict codec has no create() factory`);
}

/** `validateInvocation`, in the order the registry applies it. */
function validateInvocation(descriptor: (typeof REMOTE_DESCRIPTORS)[number]): void {
  validateNonempty('invocation id', descriptor.id);
  validateSegment('invocation service key', descriptor.service);
  validateWireName('invocation namespace', descriptor.namespace);
  validateWireName('invocation method', descriptor.method);
  validateCodec(descriptor.result, `${descriptor.id} result`);

  const wires = new Set<string>();
  for (const parameter of descriptor.parameters) {
    validateWireName('parameter name', parameter.name);
    validateWireName('parameter wire field', parameter.wire);
    assert.equal(wires.has(parameter.wire), false, `${descriptor.id} repeats wire field ${parameter.wire}`);
    wires.add(parameter.wire);
    assert.equal(parameter.source, 'json', 'this plugin declares no lookup parameters');
    assert.equal(
      (parameter as { lookup?: unknown }).lookup,
      undefined,
      'JSON parameters must not declare a lookup key',
    );
    validateCodec(parameter.codec, `${descriptor.id} parameter ${parameter.name}`);
  }

  // `assertExactArguments` on the Host rejects a missing wire field, so a
  // non-optional parameter must be one the Gateway will always supply.
  for (const parameter of descriptor.parameters) {
    if (parameter.acceptsUndefined === true) continue;
    assert.equal(typeof parameter.wire, 'string');
  }
}

test('descriptors satisfy the Typert registry acceptance rules', () => {
  validateSegment('package name', MAP_ADMIN_PACKAGE);
  validateWireName('namespace', MAP_ADMIN_NAMESPACE);
  validateSegment('service key', MAP_ADMIN_SERVICE_KEY);

  const endpoints = new Set<string>();
  const ids = new Set<string>();
  for (const descriptor of REMOTE_DESCRIPTORS) {
    validateInvocation(descriptor);

    // `DescriptorStore.validate`: endpoints and invocation ids are unique, so a
    // second registration of the same package cannot collide either.
    const endpoint = `${descriptor.namespace}/${descriptor.method}`;
    assert.equal(endpoints.has(endpoint), false, `duplicate endpoint ${endpoint}`);
    endpoints.add(endpoint);
    assert.equal(ids.has(descriptor.id), false, `duplicate invocation id ${descriptor.id}`);
    ids.add(descriptor.id);

    assert.equal(descriptor.id, `${MAP_ADMIN_PACKAGE}#${endpoint}`);
    assert.equal(descriptor.service, MAP_ADMIN_SERVICE_KEY);
    assert.deepEqual(descriptor.invocation, { kind: 'direct' });
  }

  assert.deepEqual([...endpoints].sort(), REMOTE_METHODS.map((method) => `${MAP_ADMIN_NAMESPACE}/${method}`).sort());
});

test('host and client contributions agree on every descriptor', () => {
  const host = buildContribution();
  const client = buildClientContribution();

  // The registry validates `package`, `face`, `schemas`, `model`, and
  // `invocations`; the Client mount validates `package` and `descriptors`.
  validateSegment('package name', host.package);
  assert.equal(host.face, 'host');
  assert.ok(Array.isArray(host.schemas));
  assert.equal(host.schemas.length, 0, 'this plugin contributes no generated schemas');
  assert.equal(typeof host.model, 'object');

  assert.equal(client.package, host.package);
  assert.deepEqual(client.descriptors, host.invocations);

  // Every descriptor must be callable by name from the namespace service, and
  // the client bundle's types rely on that exact spelling.
  assert.deepEqual(
    host.invocations.map((entry) => entry.method),
    [...REMOTE_METHODS],
  );
});

test('receiver exposes a Gateway-valid typertRemote binding', async () => {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'remote_map' });
  await store.save(result.base, result);
  try {
    const service = createMapAdminService(store, { rootLabel: 'contract/maps' });
    const binding = service.typertRemote;

    // `readBinding` compares these fields on every dispatch. `service` must be
    // the live instance, because Cordis unwraps its tracing proxy to it.
    assert.equal(binding.service, service);
    assert.equal(binding.serviceKey, MAP_ADMIN_SERVICE_KEY);
    assert.equal(binding.namespace, MAP_ADMIN_NAMESPACE);
    assert.equal(Object.isFrozen(binding), true);

    // Discovery is per-endpoint: the binding's namespace must be the one the
    // descriptors declare, or claims and dispatch disagree.
    const namespaces = new Set(REMOTE_DESCRIPTORS.map((entry) => entry.namespace));
    assert.deepEqual([...namespaces], [binding.namespace]);

    // `methodParameterNames` reads the method source text; the Gateway then
    // `Reflect.get`s it off the call receiver, so each one must exist there.
    for (const method of REMOTE_METHODS) {
      const fn = (service as unknown as Record<string, unknown>)[method];
      assert.equal(typeof fn, 'function', `${method} must be callable on the receiver`);
    }
  } finally {
    await cleanup(dir);
  }
});

test('receiver answers every exposed method', async () => {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'remote_map' });
  await store.save(result.base, result);
  try {
    const service = createMapAdminService(store);

    const overview = await service.overview();
    assert.equal(overview.maps, 1);
    assert.ok(overview.entities > 0);

    assert.deepEqual((await service.maps()).map((map) => map.id), ['remote_map']);
    assert.equal((await service.detail('remote_map')).id, 'remote_map');
    assert.match(await service.card('remote_map'), /^\[MAP remote_map/);
    assert.match((await service.preview('remote_map')).svg, /^<svg /);
    assert.equal((await service.rollbackTargets('remote_map')).length, 1);
    assert.equal((await service.selfcheck()).ok, true);

    // Failure paths surface as rejections; the Gateway folds them into the
    // Remote error branch, so they must not be silently swallowed here.
    await assert.rejects(() => service.detail('missing_map'));
  } finally {
    await cleanup(dir);
  }
});

test('the client bundle carries the descriptors the Host registers', async () => {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const bundle = await readFile(join(root, 'lib', 'client.js'), 'utf8');

  // The descriptors live in one module shared by both halves, so the bundle
  // must contain the namespace it will mount and must not re-declare a
  // different one.
  assert.ok(bundle.includes(`"${MAP_ADMIN_NAMESPACE}"`), 'bundle must name the mapAdmin namespace');
  assert.ok(bundle.includes('$mount'), 'bundle must mount its contribution');
  assert.ok(bundle.includes('settings.section'), 'bundle must register the settings section');
  assert.ok(
    bundle.includes('remote.mapAdmin'),
    'bundle must wait for the mounted namespace before rendering',
  );
});

test('every client call site supplies as many arguments as its descriptor declares', async () => {
  // Typert checks positional arity before dispatch: a declared second parameter
  // must be supplied even when `acceptsUndefined` is set. Reading the call sites
  // from source is deliberate — a type-level `view?: string` hides the mismatch,
  // which is exactly how the settings preview shipped broken.
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const source = await readFile(join(repoRoot, 'src', 'client', 'settings-page.ts'), 'utf8');
  // Normalise whitespace first so a call wrapped across lines still counts as one
  // `requireRemote().method(...)` site; the argument text itself is untouched.
  const flat = source.replace(/\s+/g, ' ');
  const calls = [...flat.matchAll(/requireRemote\(\)\.(\w+)\(([^)]*)\)/g)];
  assert.ok(calls.length > 0, 'expected at least one remote call');

  for (const call of calls) {
    const method = call[1]!;
    const args = call[2]!.trim();
    const supplied = args.length === 0 ? 0 : args.split(',').length;
    const descriptor = REMOTE_DESCRIPTORS.find((item) => item.method === method);
    assert.ok(descriptor !== undefined, `no descriptor for ${method}`);
    assert.ok(
      supplied >= descriptor.parameters.length,
      `${method}: supplied ${supplied} argument(s), descriptor declares ${descriptor.parameters.length}`,
    );
  }
});
