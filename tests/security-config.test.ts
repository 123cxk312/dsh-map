import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { createSafeFs, resolveSecurityConfig } from '../src/security/index.ts';

test('a package store keeps its audit log outside node_modules', () => {
  const root = join(tmpdir(), 'probe', 'node_modules', 'mapforge', 'maps');
  const config = resolveSecurityConfig({ storeRoot: root });
  const relativeToStore = relative(root, config.audit.file);
  assert.ok(relativeToStore.startsWith('..'), 'audit file must live outside the store');
  assert.ok(
    !config.audit.file.includes(`${sep}node_modules${sep}`),
    'audit file must not be inside node_modules',
  );
});

test('a normal store keeps the audit log in .audit/security.jsonl', () => {
  const root = join(tmpdir(), 'probe', 'maps');
  const config = resolveSecurityConfig({ storeRoot: root });
  assert.equal(config.audit.file, join(root, '.audit', 'security.jsonl'));
});

test('an explicit audit file still cannot escape the store root', () => {
  const root = join(tmpdir(), 'probe', 'maps');
  assert.throws(
    () => resolveSecurityConfig({ storeRoot: root, audit: { file: '../../outside.jsonl' } }),
    /must stay inside the store root/,
  );
});

test('a read against a package store creates no .audit inside it', async () => {
  const root = join(
    tmpdir(),
    `dsh-map-audit-probe-${process.pid}-${Date.now()}`,
    'node_modules',
    'mapforge',
    'maps',
  );
  mkdirSync(join(root, 'map_a'), { recursive: true });
  writeFileSync(join(root, 'map_a', 'meta.json'), '{"status":"draft"}\n', 'utf8');
  try {
    const config = resolveSecurityConfig({ storeRoot: root });
    const fs = createSafeFs(config, { durability: 'none' });
    await fs.readdir({ path: root, mode: 'list', purpose: 'map' });
    await fs.stat({ path: join(root, 'map_a', 'meta.json'), mode: 'stat', purpose: 'map' });

    assert.equal(existsSync(join(root, '.audit')), false, 'package store must stay clean');
    // The event still lands, just outside the package.
    assert.equal(existsSync(config.audit.file), true, 'audit must still be written elsewhere');
  } finally {
    rmSync(join(root, '..', '..', '..'), { recursive: true, force: true });
  }
});
