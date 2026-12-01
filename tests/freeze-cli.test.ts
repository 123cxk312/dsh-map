import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeSyntheticStitched } from './synthetic-image.ts';

/**
 * F10: the CLI's freeze path end to end.
 *
 * `store.freeze()` deliberately does not rebuild the mapset — doing so inside the store's per-id lock
 * deadlocks. That leaves the rebuild to the CLI, and only an end-to-end run can prove it is wired: a unit
 * test of `refreshMapSetAfterFreeze` passes just as happily when nobody calls it.
 *
 * Runs `src/cli/mapforge.ts`, never the bundle: a stale `lib/` would test the previous build.
 */

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(REPO_ROOT, 'src', 'cli', 'mapforge.ts');

/** A store root in its own parent, mirroring the real `maps/` + `config/` layout. */
async function sandbox(): Promise<{ parent: string; root: string }> {
  const parent = await mkdtemp(join(tmpdir(), 'f10-cli-freeze-'));
  const root = join(parent, 'maps');
  await mkdir(root, { recursive: true });
  return { parent, root };
}

function run(args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 180_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('T24: build → freeze → verify stays valid', async () => {
  // The sequence that failed before F10: the index was built while the map was a draft, so freezing left it
  // stale and `manifest verify` reported a hash mismatch on a map nobody had touched.
  const { parent, root } = await sandbox();
  try {
    const init = run(['init', 't1', '--preset', 'maze', '--width', '21', '--height', '15', '--out', root]);
    assert.equal(init.status, 0, `init: ${init.stderr}`);
    const validate = run(['validate', 't1', '--out', root]);
    assert.equal(validate.status, 0, `validate: ${validate.stderr}`);
    const preview = run(['preview', 't1', '--scale', '2', '--out', root]);
    assert.equal(preview.status, 0, `preview: ${preview.stderr}`);
    const build = run(['manifest', 'build', '--out', root]);
    assert.equal(build.status, 0, `manifest build: ${build.stderr}`);

    const freeze = run(['freeze', 't1', '--out', root]);
    assert.equal(freeze.status, 0, `freeze: ${freeze.stderr}`);

    const verify = run(['manifest', 'verify', '--out', root]);
    assert.equal(
      verify.status,
      0,
      `manifest verify must pass after a freeze, saw exit ${String(verify.status)}: ${verify.stderr}`,
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('T25: freeze prints MAPSET and the absolute mapset path', async () => {
  const { parent, root } = await sandbox();
  try {
    run(['init', 't1', '--preset', 'maze', '--width', '21', '--height', '15', '--out', root]);
    run(['validate', 't1', '--out', root]);
    run(['preview', 't1', '--scale', '2', '--out', root]);
    run(['manifest', 'build', '--out', root]);
    const freeze = run(['freeze', 't1', '--out', root]);
    assert.equal(freeze.status, 0, freeze.stderr);
    assert.match(freeze.stdout, /^MAPSET default maps=1 set=sha256:/m);
    assert.match(freeze.stdout, /^WROTE .*mapset\.json$/m);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('T11: CLI freeze records completed_by and cli-explicit', async () => {
  const { parent, root } = await sandbox();
  try {
    run(['init', 't1', '--preset', 'maze', '--width', '21', '--height', '15', '--out', root]);
    run(['validate', 't1', '--out', root]);
    run(['preview', 't1', '--scale', '2', '--out', root]);
    const freeze = run(['freeze', 't1', '--by', 'tester', '--out', root]);
    assert.equal(freeze.status, 0, freeze.stderr);

    const base = JSON.parse(readFileSync(join(root, 't1', 'base.json'), 'utf8')) as {
      meta: { completed_by?: string; freeze_authorization?: string };
    };
    assert.equal(base.meta.completed_by, 'tester');
    assert.equal(base.meta.freeze_authorization, 'cli-explicit');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('T12: init --freeze records cli-pipeline', async () => {
  const { parent, root } = await sandbox();
  try {
    // `init --freeze` writes a map and freezes it in one step. Validation is written by the command itself,
    // so no separate validate run is needed here.
    const init = run(['init', 'p1', '--preset', 'maze', '--width', '21', '--height', '15', '--freeze', '--out', root]);
    assert.equal(init.status, 0, init.stderr);
    const base = JSON.parse(readFileSync(join(root, 'p1', 'base.json'), 'utf8')) as {
      meta: { freeze_authorization?: string };
    };
    assert.equal(base.meta.freeze_authorization, 'cli-pipeline');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('T12b: build-image --freeze freezes the map and its mapset entry', async (t) => {
  // The defect this pins: `build-image --freeze` used to return before reading its own flag, so a pipeline
  // that asked for a frozen map silently got a draft. `--no-characters` keeps the fixture small and stable;
  // the character seed set is irrelevant to whether the freeze happened.
  //
  // The image is synthetic rather than `samples/rpg-dungeon-2/stitched.png`: that file is third-party artwork
  // and is not in the repository, so depending on it would make a fresh clone skip this test (or fail).
  const { parent, root } = await sandbox();
  const stitched = join(parent, 'stitched.png');
  await writeSyntheticStitched(stitched);
  // Declared outside the try so the cleanup can see it if the retry ran.
  let retryParent: string | undefined;
  try {
    const build = run([
      'build-image', '--id', 'img1', '--stitched', stitched, '--tile', '64',
      '--source-scale', '2', '--dedup', '95', '--no-characters', '--freeze', '--out', root,
    ]);
    // A silent `return` on a non-zero status would turn this test into a no-op exactly when it matters.
    //
    // One failure is environment noise rather than behaviour: `build-image` runs `finalizeMap`, which measures
    // load time for B-10 against a 200 ms budget. Under a parallel suite that measurement occasionally reads
    // >200 ms on a map that loads in ~40 ms alone, and the freeze gate then refuses with `VALIDATION_FAILED`.
    // That is the same Windows/timing flake already documented for `image-build.test.ts`; it says nothing about
    // `--freeze`, so it is re-run once rather than asserted away.
    let attempt = build;
    let attemptRoot = root;
    if (attempt.status !== 0 && /E VALIDATION_FAILED/.test(attempt.stderr)) {
      // One retry in a FRESH store: the first attempt may have already frozen img1 before failing on a later
      // step, and re-freezing a completed map fails with BASE_FROZEN — which would hide the original reason.
      // The only expected cause here is the B-10 load-time measurement, which reads >200 ms under a parallel
      // suite on a map that loads in ~40 ms alone. If the retry also fails, the assertion carries the real
      // failing checks so the cause is visible rather than guessed.
      const retry = await sandbox();
      retryParent = retry.parent;
      attemptRoot = retry.root;
      attempt = run([
        'build-image', '--id', 'img1', '--stitched', stitched, '--tile', '64',
        '--source-scale', '2', '--dedup', '95', '--no-characters', '--freeze', '--out', retry.root,
      ]);
    }
    if (attempt.status !== 0) {
      const reportPath = join(attemptRoot, 'img1', 'validation.json');
      const failing = existsSync(reportPath)
        ? (
            JSON.parse(readFileSync(reportPath, 'utf8')) as {
              checks?: Array<{ id?: string; name?: string; status?: string; metric?: string }>;
            }
          ).checks?.filter((check) => check.status === 'fail')
        : undefined;
      assert.fail(
        `build-image failed (${String(attempt.status)}):\n${attempt.stderr}\n` +
          `failing checks: ${JSON.stringify(failing ?? 'no validation.json')}`,
      );
    }

    const base = JSON.parse(readFileSync(join(attemptRoot, 'img1', 'base.json'), 'utf8')) as {
      meta: {
        status?: string;
        freeze_hash?: string | null;
        freeze_authorization?: string;
        completed_by?: string;
      };
    };
    assert.equal(base.meta.status, 'completed', 'the flag must actually freeze the map');
    assert.equal(base.meta.freeze_authorization, 'cli-pipeline');
    assert.equal(base.meta.completed_by, 'mapforge');
    assert.match(base.meta.freeze_hash ?? '', /^sha256:[0-9a-f]{64}$/);

    // The freeze prints its own lines; their absence is how a no-op looks from the outside.
    assert.match(attempt.stdout, /^MAPSET default maps=1 set=sha256:/m);
    assert.match(attempt.stdout, /^WROTE .*mapset\.json$/m);

    const mapset = JSON.parse(readFileSync(join(attemptRoot, 'mapset.json'), 'utf8')) as {
      maps: Record<string, { hashes?: { freeze?: string | null } }>;
    };
    assert.equal(
      mapset.maps.img1!.hashes!.freeze,
      base.meta.freeze_hash,
      'the index must record the same freeze hash as the map',
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
    if (retryParent !== undefined) await rm(retryParent, { recursive: true, force: true });
  }
});

test('T12c: build-image without --freeze leaves a draft and writes no mapset', async (t) => {
  // The complement: the flag must be the only thing that freezes. An unconditional freeze would pass T12b
  // and quietly make every build irreversible.
  const { parent, root } = await sandbox();
  const stitched = join(parent, 'stitched.png');
  await writeSyntheticStitched(stitched);
  try {
    const build = run([
      'build-image', '--id', 'img1', '--stitched', stitched, '--tile', '64',
      '--source-scale', '2', '--dedup', '95', '--no-characters', '--out', root,
    ]);
    assert.equal(build.status, 0, `build-image failed:\n${build.stderr}`);

    const base = JSON.parse(readFileSync(join(root, 'img1', 'base.json'), 'utf8')) as {
      meta: { status?: string; freeze_hash?: string | null };
    };
    assert.equal(base.meta.status, 'draft');
    assert.equal(base.meta.freeze_hash, null);
    assert.equal(existsSync(join(root, 'mapset.json')), false, 'no freeze means no index rebuild');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
