import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MapStore } from '../src/map/store.ts';
import { writeDynState } from '../src/map/dyn-store.ts';
import { cleanup, tempDir } from './helpers.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, 'src', 'cli', 'mapforge.ts');

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(args: string[]): CliResult {
  return spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
    cwd: root,
    encoding: 'utf8',
  }) as unknown as CliResult;
}

test('CLI dyn verify reports NONE for a map without dyn and B-23 passes', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_dyn_none', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    const verify = run(['dyn', 'verify', 'cli_dyn_none', '--out', dir]);
    assert.equal(verify.status, 0, verify.stderr);
    assert.match(verify.stdout, /DYN cli_dyn_none NONE/);
    assert.match(verify.stdout, /B-23 pass/);
    const alias = run(['verify', 'cli_dyn_none', '--dyn', '--out', dir]);
    assert.equal(alias.status, 0, alias.stderr);
    assert.match(alias.stdout, /B-23 pass/);
    const show = run(['dyn', 'show', 'cli_dyn_none', '--out', dir]);
    assert.equal(show.status, 0, show.stderr);
    assert.match(show.stdout, /DYN cli_dyn_none NONE/);
  } finally {
    await cleanup(dir);
  }
});

test('CLI dyn set/move/list/expire and optimistic conflict', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_dyn_facts', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    const actorFile = join(dir, 'c1.json');
    await writeFile(
      actorFile,
      `${JSON.stringify(
        {
          id: 'C1',
          kind: 'player',
          pos: [1, 1],
          state: 'current',
          conf: 1,
          ttl: 1,
          last_seen: 1,
          source: 'manual',
        },
        null,
        2,
      )}\n`,
    );
    const set = run(['dyn', 'set', 'cli_dyn_facts', 'C1', '--file', actorFile, '--add', '--out', dir]);
    assert.equal(set.status, 0, set.stderr);
    assert.match(set.stdout, /DYN SET cli_dyn_facts\/C1/);

    const list = run(['dyn', 'list', 'cli_dyn_facts', '--json', '--out', dir]);
    assert.equal(list.status, 0, list.stderr);
    const listed = JSON.parse(list.stdout) as {
      actors: Array<{ id: string; state: string; conf: number }>;
    };
    assert.equal(listed.actors[0]?.id, 'C1');

    const show = run(['dyn', 'show', 'cli_dyn_facts', '--json', '--out', dir]);
    assert.equal(show.status, 0, show.stderr);
    const shown = JSON.parse(show.stdout) as { state: { schema: string }; facts: unknown[] };
    assert.equal(shown.state.schema, 'dsh-map/dyn/2');
    assert.equal(shown.facts.length, 1);

    const moved = run([
      'dyn', 'move', 'cli_dyn_facts', 'C1', '2,2', '--expected-rev', '2', '--out', dir,
    ]);
    assert.equal(moved.status, 0, moved.stderr);
    assert.match(moved.stdout, /rev=3/);

    const conflict = run([
      'dyn', 'move', 'cli_dyn_facts', 'C1', '3,3', '--expected-rev', '2', '--out', dir,
    ]);
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /ERR_DYN_CONFLICT/);

    const future = String(Math.floor(Date.now() / 1000) + 10);
    const expired = run(['dyn', 'expire', 'cli_dyn_facts', '--at', future, '--out', dir]);
    assert.equal(expired.status, 0, expired.stderr);
    assert.match(expired.stdout, /actors=0/);
  } finally {
    await cleanup(dir);
  }
});

test('CLI dyn conflicts and archive operate on SQLite storage', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_dyn_sql', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    const actorFile = join(dir, 'c1.json');
    await writeFile(
      actorFile,
      `${JSON.stringify({ id: 'C1', kind: 'player', pos: [1, 1], state: 'current', conf: 1 }, null, 2)}\n`,
    );
    const set = run(['dyn', 'set', 'cli_dyn_sql', 'C1', '--file', actorFile, '--add', '--out', dir]);
    assert.equal(set.status, 0, set.stderr);
    const migrate = run(['dyn', 'migrate', 'cli_dyn_sql', '--to', 'sqlite', '--out', dir]);
    assert.equal(migrate.status, 0, migrate.stderr);
    assert.match(migrate.stdout, /sqlite->sqlite/);
    assert.equal(existsSync(join(dir, 'cli_dyn_sql', 'dyn', 'dyn.sqlite')), true);

    const conflict = run([
      'dyn', 'move', 'cli_dyn_sql', 'C1', '2,2',
      '--expected-rev', '2', '--expected-version', '99', '--out', dir,
    ]);
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /ERR_DYN_CONFLICT/);

    const conflicts = run(['dyn', 'conflicts', 'cli_dyn_sql', '--json', '--out', dir]);
    assert.equal(conflicts.status, 0, conflicts.stderr);
    const parsed = JSON.parse(conflicts.stdout) as {
      conflicts: Array<{ actor_id: string; operation: string }>;
    };
    assert.equal(parsed.conflicts.length, 1);
    assert.equal(parsed.conflicts[0]?.actor_id, 'C1');
    assert.equal(parsed.conflicts[0]?.operation, 'update');

    const archive = run(['dyn', 'archive', 'cli_dyn_sql', '--clear', '--json', '--out', dir]);
    assert.equal(archive.status, 0, archive.stderr);
    const archived = JSON.parse(archive.stdout) as { actors: number; cleared: boolean };
    assert.equal(archived.actors, 1);
    assert.equal(archived.cleared, true);

    const show = run(['dyn', 'show', 'cli_dyn_sql', '--out', dir]);
    assert.equal(show.status, 0, show.stderr);
    assert.match(show.stdout, /DYN cli_dyn_sql NONE/);
  } finally {
    await cleanup(dir);
  }
});

test('CLI dyn sweep removes expired actors and logs dyn_expire', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_dyn_sweep', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    const now = Math.floor(Date.now() / 1000);
    const playerFile = join(dir, 'c1.json');
    const npcFile = join(dir, 'n1.json');
    await writeFile(
      playerFile,
      `${JSON.stringify(
        { id: 'C1', kind: 'player', pos: [1, 1], state: 'current', conf: 1, ttl: 3600, last_seen: now },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      npcFile,
      `${JSON.stringify(
        { id: 'N1', kind: 'npc', pos: [2, 2], state: 'current', conf: 1, ttl: 1, last_seen: 1 },
        null,
        2,
      )}\n`,
    );
    assert.equal(run(['dyn', 'set', 'cli_dyn_sweep', 'C1', '--file', playerFile, '--add', '--out', dir]).status, 0);
    assert.equal(run(['dyn', 'set', 'cli_dyn_sweep', 'N1', '--file', npcFile, '--add', '--out', dir]).status, 0);

    const sweep = run(['dyn', 'sweep', 'cli_dyn_sweep', '--at', '100', '--out', dir]);
    assert.equal(sweep.status, 0, sweep.stderr);
    assert.match(sweep.stdout, /changed=true/);
    assert.match(sweep.stdout, /removed=1/);
    assert.match(sweep.stdout, /updated=0/);

    const show = run(['dyn', 'show', 'cli_dyn_sweep', '--json', '--out', dir]);
    assert.equal(show.status, 0, show.stderr);
    const state = JSON.parse(show.stdout) as { state: { actors: Array<{ id: string }> } };
    assert.deepEqual(state.state.actors.map((actor) => actor.id), ['C1']);

    const log = run(['log', 'list', 'cli_dyn_sweep', '--type', 'dyn_expire', '--json', '--out', dir]);
    assert.equal(log.status, 0, log.stderr);
    const events = JSON.parse(log.stdout) as { events: Array<{ payload?: { id?: string } }> };
    assert.equal(events.events.length, 1);
    assert.equal(events.events[0]?.payload?.id, 'N1');
  } finally {
    await cleanup(dir);
  }
});

test('CLI dyn candidates/promote/demote', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_dyn_promote', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    const actorFile = join(dir, 'rx1.json');
    await writeFile(
      actorFile,
      `${JSON.stringify(
        {
          id: 'RX1',
          kind: 'resource',
          pos: [2, 2],
          state: 'current',
          conf: 0.9,
          version: 3,
          ttl: 3600,
          last_seen: Math.floor(Date.now() / 1000),
        },
        null,
        2,
      )}\n`,
    );
    assert.equal(run(['dyn', 'set', 'cli_dyn_promote', 'RX1', '--file', actorFile, '--add', '--out', dir]).status, 0);

    const candidates = run(['dyn', 'candidates', 'cli_dyn_promote', '--json', '--out', dir]);
    assert.equal(candidates.status, 0, candidates.stderr);
    const candidateReport = JSON.parse(candidates.stdout) as {
      candidates: Array<{ id: string; keep: boolean }>;
    };
    assert.equal(candidateReport.candidates[0]?.id, 'RX1');

    const promote = run([
      'dyn', 'promote', 'cli_dyn_promote', 'RX1',
      '--var', 'dyn_rx1',
      '--when', JSON.stringify({ quest: 'Q', state: 'done' }),
      '--name', 'Chest',
      '--out', dir,
    ]);
    assert.equal(promote.status, 0, promote.stderr);
    assert.match(promote.stdout, /DYN PROMOTE cli_dyn_promote\/RX1/);
    const vars = run(['var', 'list', 'cli_dyn_promote', '--json', '--out', dir]);
    assert.equal(vars.status, 0, vars.stderr);
    const varReport = JSON.parse(vars.stdout) as { var_ids: string[] };
    assert.deepEqual(varReport.var_ids, ['dyn_rx1']);

    const demote = run(['dyn', 'demote', 'cli_dyn_promote', 'RX1', '--out', dir]);
    assert.equal(demote.status, 0, demote.stderr);
    assert.match(demote.stdout, /state=last_known/);

    const actions = run(['log', 'list', 'cli_dyn_promote', '--type', 'action_result', '--json', '--out', dir]);
    assert.equal(actions.status, 0, actions.stderr);
    const actionReport = JSON.parse(actions.stdout) as { events: Array<{ payload?: { action?: string } }> };
    assert.equal(actionReport.events.length, 2);
    assert.deepEqual(
      actionReport.events.map((event) => event.payload?.action).sort(),
      ['dyn_demote', 'dyn_promote'],
    );
  } finally {
    await cleanup(dir);
  }
});

test('CLI dyn upgrade rewrites legacy dyn/1 to dyn/2', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_dyn_upgrade', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    const store = new MapStore(dir);
    const loaded = await store.load('cli_dyn_upgrade');
    await writeDynState(store, 'cli_dyn_upgrade', {
      schema: 'dsh-map/dyn/1',
      map_id: 'cli_dyn_upgrade',
      base_hash: loaded.base.hash as `sha256:${string}`,
      rev: 1,
      actors: [
        {
          id: 'C1',
          kind: 'player',
          pos: [1, 1],
          source: { kind: 'detected', pixel: [10, 20] },
        },
      ],
      changes: [],
    }, {});

    const upgrade = run(['dyn', 'upgrade', 'cli_dyn_upgrade', '--out', dir]);
    assert.equal(upgrade.status, 0, upgrade.stderr);
    assert.match(upgrade.stdout, /dyn\/2|rev=2/);

    const show = run(['dyn', 'show', 'cli_dyn_upgrade', '--json', '--out', dir]);
    assert.equal(show.status, 0, show.stderr);
    const report = JSON.parse(show.stdout) as {
      state: { schema: string; actors: Array<{ origin?: { pixel?: number[] } }> };
      facts: Array<{ state: string }>;
    };
    assert.equal(report.state.schema, 'dsh-map/dyn/2');
    assert.deepEqual(report.state.actors[0]?.origin?.pixel, [10, 20]);

    const verify = run(['dyn', 'verify', 'cli_dyn_upgrade', '--json', '--out', dir]);
    assert.equal(verify.status, 0, verify.stderr);
    const verified = JSON.parse(verify.stdout) as { facts: { status: string } };
    assert.equal(verified.facts.status, 'pass');
  } finally {
    await cleanup(dir);
  }
});

test('CLI dyn verify accepts the migrated rpg_dungeon_2', () => {
  if (!existsSync(join(root, 'maps', 'rpg_dungeon_2', 'dyn', 'state.json'))) return;
  const result = run(['dyn', 'verify', 'rpg_dungeon_2']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DYN rpg_dungeon_2 OK/);
  assert.match(result.stdout, /B-23 pass/);
  const json = run(['dyn', 'verify', 'rpg_dungeon_2', '--json']);
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout) as {
    dyn: { ok: boolean; present: boolean; base_hash_match: boolean };
    boundary: { id: string; status: string };
    facts: { id: string; status: string };
  };
  assert.equal(report.dyn.ok, true);
  assert.equal(report.dyn.present, true);
  assert.equal(report.dyn.base_hash_match, true);
  assert.equal(report.boundary.id, 'B-23');
  assert.equal(report.boundary.status, 'pass');
  assert.equal(report.facts.id, 'B-25');
  assert.equal(report.facts.status, 'pass');
});

test('CLI dyn migrate --to sqlite and export --to json switch backends', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_dyn_sqlite', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    const actorFile = join(dir, 'c1.json');
    await writeFile(
      actorFile,
      `${JSON.stringify({ id: 'C1', kind: 'player', pos: [1, 1] })}\n`,
    );
    const set = run([
      'dyn', 'set', 'cli_dyn_sqlite', 'C1', '--file', actorFile,
      '--add', '--backend', 'json', '--out', dir,
    ]);
    assert.equal(set.status, 0, set.stderr);

    const migrate = run(['dyn', 'migrate', 'cli_dyn_sqlite', '--to', 'sqlite', '--out', dir]);
    assert.equal(migrate.status, 0, migrate.stderr);
    assert.match(migrate.stdout, /json->sqlite rev=2 actors=1/);
    assert.equal(existsSync(join(dir, 'cli_dyn_sqlite', 'dyn', 'dyn.sqlite')), true);
    const marker = JSON.parse(
      await readFile(join(dir, 'cli_dyn_sqlite', 'dyn', 'backend.json'), 'utf8'),
    ) as { backend: string };
    assert.equal(marker.backend, 'sqlite');

    const moved = run([
      'dyn', 'move', 'cli_dyn_sqlite', 'C1', '2,3',
      '--expected-version', '1', '--expected-rev', '2', '--out', dir,
    ]);
    assert.equal(moved.status, 0, moved.stderr);
    assert.match(moved.stdout, /rev=3/);

    const conflict = run([
      'dyn', 'move', 'cli_dyn_sqlite', 'C1', '3,4',
      '--expected-version', '1', '--expected-rev', '3', '--out', dir,
    ]);
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /ERR_DYN_CONFLICT/);

    const exported = run(['dyn', 'export', 'cli_dyn_sqlite', '--to', 'json', '--out', dir]);
    assert.equal(exported.status, 0, exported.stderr);
    assert.match(exported.stdout, /sqlite->json rev=3 actors=1/);
    const jsonMarker = JSON.parse(
      await readFile(join(dir, 'cli_dyn_sqlite', 'dyn', 'backend.json'), 'utf8'),
    ) as { backend: string };
    assert.equal(jsonMarker.backend, 'json');
    assert.equal(existsSync(join(dir, 'cli_dyn_sqlite', 'dyn', 'state.json')), true);
  } finally {
    await cleanup(dir);
  }
});
