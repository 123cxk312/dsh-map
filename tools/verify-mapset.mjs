#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { MapStore, loadMapSetManifest, verifyMapSet } from '../lib/index.js';

const { values } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string' },
    set: { type: 'string' },
    manifest: { type: 'string' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log('Usage: node tools/verify-mapset.mjs [--out maps] [--set default] [--manifest PATH] [--json]');
  process.exit(0);
}

const store = new MapStore(values.out ?? 'maps');
try {
  const manifest = await loadMapSetManifest(store, values.set ?? 'default', values.manifest);
  const report = await verifyMapSet(store, manifest);
  if (values.json === true) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `MAPSET ${report.set_id} ${report.ok ? 'OK' : 'FAIL'} maps=${report.maps_checked} edges=${report.edges_checked} assets=${report.assets_checked} set=${report.set_hash}`,
    );
    for (const issue of report.issues) console.error(`E ${issue.code}: ${issue.message}`);
  }
  if (!report.ok) process.exitCode = 1;
} catch (error) {
  console.error(`E ${error instanceof Error && error.code ? error.code : 'MAPSET_ERROR'}: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
