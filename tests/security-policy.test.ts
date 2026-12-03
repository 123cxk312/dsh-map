import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_DENY_PATTERNS } from '../src/security/config.ts';
import { PathPolicy } from '../src/security/policy.ts';
import { FsDeniedError } from '../src/security/types.ts';

const ROOT = 'C:\\work\\maps';
const INPUT = 'C:\\work\\input';

function policy(): PathPolicy {
  return new PathPolicy({
    roots: [{ path: ROOT, read: true, write: true, label: 'workspace' }],
    inputRoots: [INPUT],
    deny: [
      '**/.dsh-dev/.credentials.yaml',
      '**/auth.json',
      '**/.env',
      '**/*.pem',
      '**/*.sav',
    ],
    platform: 'win32',
  });
}

function denied(code: string) {
  return (error: unknown): boolean => error instanceof FsDeniedError && error.code === code;
}

test('normalizes Windows paths and resolves dot segments', () => {
  const p = policy();
  assert.equal(p.normalize(`${ROOT}\\a\\..\\b`), `${ROOT}\\b`);
  assert.equal(p.normalize('..\\evil', ROOT), 'C:\\work\\evil');
  assert.equal(p.normalize('C:/work/maps/a'), 'C:\\work\\maps\\a');
});

test('rejects unsupported Windows path forms', () => {
  const p = policy();
  for (const value of [
    '\\\\server\\share\\x',
    '\\\\?\\C:\\work\\maps\\x',
    'C:relative',
    `${ROOT}\\file.txt:stream`,
    `${ROOT}\\CON`,
    `${ROOT}\\.CON`,
    `${ROOT}\\CLOCK$`,
    `${ROOT}\\COM1 .txt`,
    `${ROOT}\\PROGRA~1\\x`,
    `${ROOT}\\AUTH~A.JSO`,
    `${ROOT}\\trailing.`,
    `${ROOT}\\trailing `,
    `${ROOT}\\a\0b`,
  ]) {
    assert.throws(() => p.normalize(value), denied('FS_UNSUPPORTED_PATH'), value);
  }
});

test('isWithin uses path segments, not string prefixes', () => {
  const p = policy();
  assert.equal(p.isWithin(ROOT, `${ROOT}\\a`), true);
  assert.equal(p.isWithin(ROOT, ROOT), true);
  assert.equal(p.isWithin(ROOT, 'C:\\work\\maps-evil\\a'), false);
  assert.equal(p.isWithin(ROOT, 'C:\\WORK\\MAPS\\a'), true);
  assert.equal(p.isWithin(ROOT, 'C:\\work'), false);
});

test('root capabilities distinguish read from write', () => {
  const p = policy();
  assert.equal(p.decide(`${ROOT}\\a.txt`, 'read').allowed, true);
  assert.equal(p.decide(`${ROOT}\\a.txt`, 'write').allowed, true);

  const input = p.decide(`${INPUT}\\shot.png`, 'read');
  assert.equal(input.allowed, true);
  assert.equal(input.root?.label, 'input');
  assert.equal(p.decide(`${INPUT}\\shot.png`, 'write').code, 'FS_DENIED_WRITE');
  assert.equal(p.decide('C:\\work\\other\\x', 'read').code, 'FS_OUTSIDE_ROOT');
});

test('deny patterns win over allowed roots', () => {
  const p = policy();
  assert.equal(
    p.decide(`${ROOT}\\.dsh-dev\\.credentials.yaml`, 'read').code,
    'FS_SECRET_DENIED',
  );
  assert.equal(p.decide(`${ROOT}\\auth.json`, 'read').code, 'FS_SECRET_DENIED');
  assert.equal(p.decide(`${ROOT}\\nested\\.env`, 'read').code, 'FS_SECRET_DENIED');
  assert.equal(p.decide(`${ROOT}\\cert.pem`, 'read').code, 'FS_SECRET_DENIED');
  assert.equal(p.decide(`${ROOT}\\slot1.sav`, 'read').code, 'FS_SECRET_DENIED');
  assert.equal(
    p.decide('C:\\work\\outside\\.dsh-dev\\.credentials.yaml', 'read').code,
    'FS_SECRET_DENIED',
  );
  assert.equal(p.decide(`${ROOT}\\map.json`, 'read').allowed, true);
});

test('one-shot grants are scoped by call id and are read-only', () => {
  const p = policy();
  const outside = 'C:\\work\\outside';
  p.addOneShotGrant('call-1', outside);

  assert.equal(p.decide(`${outside}\\a.txt`, 'read', 'call-1').allowed, true);
  assert.equal(p.decide(`${outside}\\a.txt`, 'write', 'call-1').code, 'FS_DENIED_WRITE');
  assert.equal(p.decide(`${outside}\\a.txt`, 'read', 'call-2').code, 'FS_OUTSIDE_ROOT');

  p.clearOneShotGrants('call-1');
  assert.equal(p.decide(`${outside}\\a.txt`, 'read', 'call-1').code, 'FS_OUTSIDE_ROOT');
});

test('longest root wins when roots overlap', () => {
  const p = policy();
  p.addRoot({ path: `${ROOT}\\special`, read: true, write: false, label: 'special-readonly' });
  assert.equal(p.decide(`${ROOT}\\special\\a.txt`, 'read').allowed, true);
  assert.equal(p.decide(`${ROOT}\\special\\a.txt`, 'write').code, 'FS_DENIED_WRITE');
  assert.equal(p.decide(`${ROOT}\\other\\a.txt`, 'write').allowed, true);
});

/**
 * The shipped deny list, not the five-pattern subset `policy()` builds above.
 *
 * Two defects are pinned here: the old `save` glob denied `save.ts` (a source file this project reads), and
 * neither `.git` nor `node_modules` was denied at all, so a path could resolve into either.
 */
test('default deny list covers credentials.json', () => {
  // `.credentials.yaml` alone missed the JSON spelling used by several cloud SDKs.
  assert.ok(DEFAULT_DENY_PATTERNS.includes('**/credentials.json'));
});

test('the shipped deny list blocks repositories, dependencies and saves', () => {
  const real = new PathPolicy({
    roots: [{ path: process.cwd(), read: true, write: true }],
    deny: DEFAULT_DENY_PATTERNS,
  });
  const denied = [
    '.git/config',
    '.git',
    'node_modules/x/y.js',
    'node_modules',
    '.env',
    'slot1.sav',
    'saves/a.json',
    'save',
    'save.json',
    'save_01.json',
  ];
  for (const path of denied) {
    assert.notEqual(real.matchDeny(path), undefined, `${path} must be denied`);
  }
  // Overmatching is a real failure mode too: a bare prefix glob ate source files, and an unanchored
  // `.git` would also eat `.gitignore`.
  const allowed = [
    'plain.ts',
    'saveFile.ts',
    'save.ts',
    'saver.ts',
    'savedMaps/a.json',
    '.gitignore',
    '.github/workflows/ci.yml',
    'node_modulesX/a.js',
  ];
  for (const path of allowed) {
    assert.equal(real.matchDeny(path), undefined, `${path} must be allowed`);
  }
});

test('the save relaxation covers source files only', () => {
  // The previous pattern chose source files over the save files it was meant to protect. Both halves are
  // asserted so the trade is explicit rather than a silent widening.
  const real = new PathPolicy({
    roots: [{ path: process.cwd(), read: true, write: true }],
    deny: DEFAULT_DENY_PATTERNS,
  });
  for (const path of ['save.ts', 'saveFile.ts', 'save.test.ts', 'saver.ts']) {
    assert.equal(real.matchDeny(path), undefined, `${path} must now be allowed`);
  }
  for (const path of ['save', 'save.json', 'save_01.json']) {
    assert.notEqual(real.matchDeny(path), undefined, `${path} must stay denied`);
  }
  assert.equal(DEFAULT_DENY_PATTERNS.length, 25, 'the list has 25 entries');
});

test('an 8.3 short name in an existing prefix is resolved, not rejected', () => {
  // GitHub's Windows runner keeps %TEMP% under `C:\Users\RUNNER~1\…`. The 8.3 rule exists so a
  // caller cannot alias a protected file (`CREDEN~1.YAM` → `.credentials.yaml`), but applying it to
  // the machine's own profile rejected every path and failed 311 tests on 2026-11-30. The existing
  // prefix is expanded, and the expanded form is returned: `SafeFs` re-resolves with `realpath`,
  // and a short/long mismatch would otherwise read as a symlink escape.
  const p = new PathPolicy({
    roots: [{ path: 'C:\\Users\\RUNNER~1\\Temp\\maps', read: true, write: true }],
    platform: 'win32',
    realpath: (path) => path.replace('RUNNER~1', 'runneradmin'),
  });
  const short = p.normalize('C:\\Users\\RUNNER~1\\Temp\\maps\\a');
  assert.equal(short, 'C:\\Users\\RUNNER~1\\Temp\\maps\\a', 'the caller keeps the path it asked for');
  assert.equal(p.decide(short, 'read').allowed, true, 'the lexical form is allowed');
  // SafeFs re-checks the realpath; it must be allowed too, not reported as an escape.
  assert.equal(
    p.decide('C:\\Users\\runneradmin\\Temp\\maps\\a', 'read').allowed,
    true,
    'the resolved form is allowed as well',
  );
});

test('a short name the caller introduces is still rejected', () => {
  // The fake volume resolves nothing, so the segment survives canonicalisation and the guard fires.
  const p = new PathPolicy({
    roots: [{ path: ROOT, read: true, write: true }],
    platform: 'win32',
    realpath: (path) => path,
  });
  assert.throws(() => p.normalize(`${ROOT}\\CREDEN~1.YAM`), denied('FS_UNSUPPORTED_PATH'));
});

