import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { join } from 'node:path';
import { MapAdmin } from '../src/host/admin.ts';
import { MapAdminActions } from '../src/host/admin-actions.ts';
import { buildRenderFrame } from '../src/view/frame.ts';
import { frameToSvg } from '../src/view/svg.ts';
import { appendTokenRecord } from '../src/map/token-observer.ts';
import {
  REMOTE_METHODS,
  MAP_ADMIN_NAMESPACE,
  MAP_ADMIN_SERVICE_KEY,
  buildClientContribution,
  buildContribution,
} from '../src/host/admin-descriptors.ts';
import { MapAdminService, createMapAdminService } from '../src/host/admin-remote.ts';
import { MapAdminServiceBase } from '../src/host/admin-service.ts';
import { MapStore } from '../src/map/store.ts';
import { buildMapSetManifest } from '../src/map/manifest.ts';
import { loadMapSetSpec, writeMapSetManifest } from '../src/map/manifest-store.ts';
import { cleanup, cleanupParent, fixture, tempDir, writePassingValidation } from './helpers.ts';

/**
 * A store in its own parent directory.
 *
 * `refreshMapSetAfterFreeze` resolves the spec at `dirname(store.root)/config/mapset.json`, mirroring the
 * real layout where `maps/` and `config/` are siblings. A store created directly in `%TEMP%` would share one
 * `%TEMP%/config` with every other test — so one test's spec would decide another test's rebuild.
 */
async function seeded(): Promise<{ dir: string; store: MapStore }> {
  const parent = await tempDir('f10-host-admin-');
  const dir = join(parent, 'maps');
  await mkdir(dir, { recursive: true });
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'admin_map' });
  await store.save(result.base, result);
  return { dir, store };
}

test('admin overview and detail report store facts', async () => {
  const { dir, store } = await seeded();
  try {
    const admin = new MapAdmin(store, { rootLabel: 'test/maps', version: '9.9.9' });
    const overview = await admin.overview();
    assert.equal(overview.version, '9.9.9');
    assert.equal(overview.root, 'test/maps');
    assert.equal(overview.maps, 1);
    assert.ok(overview.entities > 0);
    assert.equal(overview.health.find((entry) => entry.id === 'store')?.ok, true);

    const maps = await admin.maps();
    assert.deepEqual(maps.map((map) => map.id), ['admin_map']);

    const detail = await admin.detail('admin_map');
    assert.equal(detail.id, 'admin_map');
    assert.deepEqual(detail.size, [8, 8]);
    assert.equal(detail.status, 'draft');
    assert.match(detail.hash, /^sha256:/);
    // Three states, not a boolean: a map with no DYN data and a map whose DYN
    // data cannot be read must be distinguishable by the client.
    assert.equal(detail.dyn.status, 'missing');
    assert.equal(detail.dyn.present, false);
    assert.equal(detail.dyn.error, null);
    assert.ok(detail.validation.pass > 0);
    assert.deepEqual(detail.conflicts, []);
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('a corrupt sqlite DYN backend is reported as an error too', async () => {
  const { dir, store } = await seeded();
  try {
    const dynDir = join(dir, 'admin_map', 'dyn');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dynDir, { recursive: true });
    await writeFile(join(dynDir, 'backend.json'), JSON.stringify({ backend: 'sqlite' }));
    await writeFile(join(dynDir, 'dyn.sqlite'), Buffer.from('this is not a database'));

    const admin = new MapAdmin(store);
    const overview = await admin.overview();
    assert.equal(overview.health.find((entry) => entry.id === 'dyn')?.ok, false);

    const detail = await admin.detail('admin_map');
    assert.ok(detail.dyn.error !== null);
    assert.ok(detail.validation.failureDetails.some((item) => item.id === 'B-25'));
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('admin preview returns SVG without writing files', async () => {
  const { dir, store } = await seeded();
  try {
    const admin = new MapAdmin(store);
    const preview = await admin.preview('admin_map', 'top_down');
    assert.equal(preview.map_id, 'admin_map');
    assert.equal(preview.view, 'top_down');
    assert.ok(preview.width > 0);
    assert.match(preview.svg, /^<svg /);
    assert.ok(preview.primitives > 0);
    // Unknown views fall back to the inferred default instead of throwing.
    const fallback = await admin.preview('admin_map', 'not-a-view');
    assert.ok(fallback.view.length > 0);
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('admin preview omits the in-SVG HUD that the settings caption already shows', async () => {
  const { dir, store } = await seeded();
  try {
    const admin = new MapAdmin(store);
    const preview = await admin.preview('admin_map', 'top_down');
    assert.equal(preview.svg.includes('data-layer="hud"'), false);
    assert.equal(preview.svg.includes('scale 8px/tile'), false);
    // The map content is still drawn; only the legend layer is gone.
    assert.match(preview.svg, /data-layer="terrain"/);
    assert.ok(preview.primitives > 0);
    assert.equal(preview.width > 0 && preview.height > 0, true);

    // The default frame builder still draws the HUD for CLI/viewer callers.
    const loaded = await store.load('admin_map');
    const frame = buildRenderFrame(loaded, { view: 'top_down', scale: 8, padding: 8 });
    const svg = frameToSvg(frame);
    assert.equal(svg.includes('data-layer="hud"'), true);
    assert.equal(svg.includes('scale 8px/tile'), true);
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('a screenshot plan writes nothing until it is committed', async () => {
  // The screenshot path used to save a `probe_<id>` map while merely planning.
  // Declining the plan then left a half-built map, and committing rewrote it.
  const { dir, store } = await seeded();
  try {
    const shots = join(dir, 'shots');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(shots, { recursive: true });
    const sharp = (await import('sharp')).default;
    const tile = 64;
    const size = tile * 4;
    const data = Buffer.alloc(size * size * 3);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const offset = (y * size + x) * 3;
        const wall = x >= tile * 3 || y < tile;
        data[offset] = wall ? 45 : 178;
        data[offset + 1] = wall ? 78 : 154;
        data[offset + 2] = wall ? 120 : 112;
      }
    }
    // `planImport` takes a directory of captures, so each screenshot of one map
    // is a file inside it.
    await sharp(data, { raw: { width: size, height: size, channels: 3 } })
      .png()
      .toFile(join(shots, 'shot.png'));

    const actions = new MapAdminActions(store);
    const plan = await actions.planImport({
      source: 'screenshots',
      path: shots,
      map_id: 'shot_map',
      name: 'Shot map',
    });

    assert.ok(
      plan.steps.some((step) => step.step === 'dry-run'),
      JSON.stringify(plan.steps),
    );
    // The plan text has to say what the hash covers, or a reader will compare it
    // against an existing map's version and think the import is inconsistent.
    const dryRun = plan.steps.find((step) => step.step === 'dry-run');
    assert.match(dryRun?.detail ?? '', /content hash of a fresh map/);
    // Nothing may exist under the probe name after planning.
    assert.equal(await store.exists('probe_shot_map'), false);
    assert.equal(await store.exists('shot_map'), false);

    const result = await actions.commitImport(plan.plan_id);
    assert.equal(result.map_id, 'shot_map');
    const loaded = await store.load('shot_map');
    assert.equal(loaded.base.id, 'shot_map');
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('import plan validates then commits exactly once', async () => {
  const { dir, store } = await seeded();
  try {
    const csv = join(dir, 'input.csv');
    await writeFile(csv, '###\n#.#\n###\n');
    const actions = new MapAdminActions(store);

    const plan = await actions.planImport({
      source: 'csv',
      path: csv,
      map_id: 'imported_map',
      name: 'Imported',
    });
    assert.equal(plan.map_exists, false);
    assert.ok(plan.steps.some((step) => step.step === 'parse-source'));
    assert.ok(plan.steps.some((step) => step.detail.includes('parse-source') === false));

    const result = await actions.commitImport(plan.plan_id);
    assert.equal(result.map_id, 'imported_map');
    assert.ok(result.entities >= 0);
    const loaded = await store.load('imported_map');
    assert.equal(loaded.base.id, 'imported_map');

    await assert.rejects(
      () => actions.commitImport(plan.plan_id),
      /already used/,
    );
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('import plan reports a bad source in its warnings', async () => {
  const { dir, store } = await seeded();
  try {
    const actions = new MapAdminActions(store);
    const plan = await actions.planImport({
      source: 'csv',
      path: join(dir, 'missing.csv'),
      map_id: 'nope',
    });
    assert.ok(plan.warnings.length > 0);
    await assert.rejects(() => actions.commitImport(plan.plan_id));
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('rollback reports honestly when no version snapshot exists', async () => {
  const { dir, store } = await seeded();
  try {
    const actions = new MapAdminActions(store);
    const targets = await actions.rollbackTargets('admin_map');
    // `seeded()` saves once, and the first save replaces nothing, so there is no snapshot yet.
    assert.equal(targets.length, 1);
    assert.equal(targets[0]?.note, 'current version');

    const same = await actions.rollback('admin_map', targets[0]!.hash);
    assert.equal(same.restored, false);
    assert.equal(same.reason, 'already at this version');

    // The old text pointed at `mapforge freeze`, which does not write snapshots — a dead end for the user.
    const other = await actions.rollback('admin_map', `sha256:${'0'.repeat(64)}`);
    assert.equal(other.restored, false);
    assert.match(other.reason ?? '', /no snapshot for this hash/);
    assert.match(other.reason ?? '', /snapshots are written on save/);
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('T10b: the host freeze also rebuilds the mapset entry', async () => {
  // The settings path has its own rebuild call; a unit test of the refresh would pass with the call removed.
  const { dir, store } = await seeded();
  try {
    await writePassingValidation(store, 'admin_map');
    const spec = await loadMapSetSpec(store, 'default');
    await writeMapSetManifest(store, await buildMapSetManifest(store, spec));

    const actions = new MapAdminActions(store);
    await actions.freeze('admin_map');

    const index = JSON.parse(readFileSync(join(dir, 'mapset.json'), 'utf8')) as {
      maps: Record<string, { status?: string; hashes?: { freeze?: string | null } }>;
    };
    assert.equal(index.maps.admin_map!.status, 'completed', 'the index must show the map as completed');
    assert.notEqual(index.maps.admin_map!.hashes!.freeze ?? null, null, 'the index must carry the freeze hash');
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('freeze writes a freeze hash for the current version', async () => {
  const { dir, store } = await seeded();
  try {
    // Freezing now requires a validation report for the current content hash.
    await writePassingValidation(store, 'admin_map');
    const actions = new MapAdminActions(store);
    const frozen = await actions.freeze('admin_map');
    assert.match(frozen.freeze_hash, /^sha256:/);
    const loaded = await store.load('admin_map');
    assert.equal(loaded.base.meta.status, 'completed');
    // Both the actor and the authorisation channel are set by the host, not passed in: an RPC parameter
    // that carries the authorisation lets the caller authorise itself.
    assert.equal(loaded.base.meta.completed_by, 'settings-page');
    assert.equal(loaded.base.meta.freeze_authorization, 'human-settings');
    assert.equal(frozen.authorization, 'human-settings');
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('selfcheck reports store and nav entries', async () => {
  const { dir, store } = await seeded();
  try {
    const admin = new MapAdmin(store);
    const report = await admin.selfcheck();
    assert.equal(report.ok, true);
    assert.equal(report.scope, 'smoke', 'the report must not claim full-gate scope');
    assert.deepEqual(
      report.entries.map((entry) => entry.id),
      ['store', 'hash', 'nav'],
    );
    assert.ok(report.entries.every((entry) => entry.status !== 'fail'));
    const nav = report.entries.find((entry) => entry.id === 'nav');
    assert.equal(nav?.scope, 'smoke');
    // A 96² smoke run must say what it did not measure. Otherwise `pass` reads
    // as the G2 1024² p95 gate that this code path never runs.
    assert.match(nav?.detail ?? '', /96²/);
    assert.match(nav?.detail ?? '', /1024²/);
    assert.match(nav?.detail ?? '', /bench:nav/);
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('a corrupt DYN backend is reported as an error, not as absence', async () => {
  const { dir, store } = await seeded();
  try {
    const dynDir = join(dir, 'admin_map', 'dyn');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dynDir, { recursive: true });
    await writeFile(join(dynDir, 'state.json'), '{ this is not json');

    const admin = new MapAdmin(store);
    const overview = await admin.overview();
    const dynHealth = overview.health.find((entry) => entry.id === 'dyn');
    assert.equal(dynHealth?.ok, false, 'corrupt DYN must fail the health entry');
    assert.match(dynHealth?.detail ?? '', /unreadable/);

    const detail = await admin.detail('admin_map');
    assert.equal(detail.dyn.status, 'error');
    assert.equal(detail.dyn.present, false);
    assert.ok(detail.dyn.error !== null, 'the detail must carry the reason');
    const b25 = detail.validation.failureDetails.find((item) => item.id === 'B-25');
    assert.ok(b25 !== undefined, 'B-25 must fail when the backend cannot be read');
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('remote descriptors cover the whole settings API', async () => {
  const { dir, store } = await seeded();
  try {
    const contribution = buildContribution();
    assert.equal(contribution.face, 'host');
    assert.equal(contribution.package, 'dsh-map');
    assert.equal(contribution.invocations.length, REMOTE_METHODS.length);
    assert.deepEqual(
      contribution.invocations.map((entry) => entry.method).sort(),
      [...REMOTE_METHODS].sort(),
    );
    for (const entry of contribution.invocations) {
      assert.equal(entry.service, 'mapAdmin');
      assert.equal(entry.namespace, 'mapAdmin');
      assert.equal(entry.invocation.kind, 'direct');
      assert.equal(entry.id, `dsh-map#mapAdmin/${entry.method}`);
      assert.equal(entry.result.mode, 'strict');
      // The registry validates every codec at registration time.
      assert.equal(typeof entry.result.create().parse, 'function');
      for (const parameter of entry.parameters) {
        assert.equal(parameter.source, 'json');
        assert.equal(parameter.wire, parameter.name);
        assert.equal(typeof parameter.codec.create().parse, 'function');
      }
    }

    const client = buildClientContribution();
    assert.equal(client.package, contribution.package);
    assert.deepEqual(client.descriptors.map((entry) => entry.method), [...REMOTE_METHODS]);

    // Optional parameters must be declared, or the gateway rejects the call.
    const card = contribution.invocations.find((entry) => entry.method === 'card');
    assert.deepEqual(
      card?.parameters.map((parameter) => [parameter.name, parameter.acceptsUndefined === true]),
      [['mapId', false], ['scope', true]],
    );

    const service = new MapAdminServiceBase(store);
    assert.equal((await service.overview()).maps, 1);
    assert.match(await service.card('admin_map', 'brief'), /^\[MAP admin_map/);
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('remote receiver binds its own service key and namespace', async () => {
  const { dir, store } = await seeded();
  try {
    const service = createMapAdminService(store, { rootLabel: 'test/maps' });

    // The binding is what the Gateway validates on every dispatch: `service`
    // must be the live instance, and the key/namespace must match the
    // descriptor registration.
    assert.equal(service.typertRemote.service, service);
    assert.equal(service.typertRemote.serviceKey, MAP_ADMIN_SERVICE_KEY);
    assert.equal(service.typertRemote.namespace, MAP_ADMIN_NAMESPACE);
    assert.equal(Object.isFrozen(service.typertRemote), true);

    assert.equal((await service.overview()).maps, 1);
    const listed = await service.maps();
    assert.deepEqual(listed.map((map) => map.id), ['admin_map']);
    assert.equal((await service.detail('admin_map')).id, 'admin_map');
    assert.match(await service.card('admin_map'), /^\[MAP admin_map/);
    assert.match((await service.preview('admin_map')).svg, /^<svg /);
    assert.deepEqual((await service.rollbackTargets('admin_map')).length, 1);
    assert.equal((await service.selfcheck()).ok, true);

    // Every exposed method is an ordinary prototype method reachable from the
    // receiver, which is what the Gateway's `Reflect.get` needs. They live on
    // the shared base class, so walking the chain is the real contract.
    const findMethod = (method: string): unknown => {
      let proto: object | null = MapAdminService.prototype;
      while (proto !== null) {
        const descriptor = Object.getOwnPropertyDescriptor(proto, method);
        if (descriptor !== undefined) return descriptor.value;
        proto = Object.getPrototypeOf(proto) as object | null;
      }
      return undefined;
    };
    for (const method of REMOTE_METHODS) {
      assert.equal(typeof findMethod(method), 'function', `${method} must be a prototype method`);
    }
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('overview token rollup reads the log by absolute path', async () => {
  const { dir, store } = await seeded();
  try {
    const outcome = await appendTokenRecord(store, 'admin_map', {
      at: 1,
      surface: 'map',
      op: 'status',
      chars: 4,
      tokens: 1,
      ms: 0.5,
    });
    assert.deepEqual(outcome, { ok: true });
    // The settings page runs from the profile directory, not the store root; a
    // cwd-relative log path made this rollup always report 0.
    const overview = await new MapAdmin(store).overview();
    assert.equal(overview.tokens.records, 1);
    assert.equal(overview.tokens.max, 1);
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('overview token rollup is zero for a package store and does not throw', async () => {
  const parent = await tempDir('f10-host-admin-pkg-');
  const dir = join(parent, 'node_modules', 'mapforge', 'maps');
  await mkdir(dir, { recursive: true });
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'pkg_map' });
  await store.save(result.base, result);
  try {
    const outcome = await appendTokenRecord(store, 'pkg_map', {
      at: 1,
      surface: 'map',
      op: 'status',
      chars: 4,
      tokens: 1,
      ms: 0.5,
    });
    assert.equal(outcome.ok, false);
    const overview = await new MapAdmin(store).overview();
    assert.equal(overview.tokens.records, 0);
  } finally {
    await cleanupParent(dirname(dir));
  }
});
