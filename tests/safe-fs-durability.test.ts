import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_SECURITY_LIMITS } from '../src/security/limits.ts';
import { PathPolicy } from '../src/security/policy.ts';
import { SafeFs, type SyncHooks } from '../src/security/safe-fs.ts';
import { cleanup, tempDir } from './helpers.ts';

/**
 * Durability of the atomic write.
 *
 * `writeFileAtomic` is the only atomic write in the code base, so this is the one place where "the bytes are on
 * disk" is decided for maps, VAR, DYN, logs and manifests alike. The tests below do not measure time; they
 * substitute the two flush operations and record *when* they run relative to the rename, which is the part that
 * cannot be recovered from a passing write.
 */

interface Recorder {
  readonly sync: SyncHooks;
  readonly fileCalls: string[];
  readonly directoryCalls: string[];
  /** Observed state at each hook: does the target exist, does the temp file exist. */
  readonly observations: Array<{ hook: 'file' | 'directory'; targetExists: boolean; tempExists: boolean }>;
  readonly tempPaths: string[];
}

/** A recorder that knows the target it is watching, so it can report existence at call time. */
function recorder(target: string): Recorder {
  const fileCalls: string[] = [];
  const directoryCalls: string[] = [];
  const tempPaths: string[] = [];
  const observations: Recorder['observations'] = [];
  return {
    sync: {
      async file(path: string) {
        fileCalls.push(path);
        tempPaths.push(path);
        observations.push({
          hook: 'file',
          targetExists: existsSync(target),
          tempExists: existsSync(path),
        });
      },
      async directory(path: string) {
        directoryCalls.push(path);
        observations.push({
          hook: 'directory',
          targetExists: existsSync(target),
          tempExists: existsSync(path),
        });
      },
    },
    fileCalls,
    directoryCalls,
    observations,
    tempPaths,
  };
}

function safeFs(root: string, options: { durability?: 'fsync' | 'none'; sync?: SyncHooks } = {}): SafeFs {
  return new SafeFs({
    policy: new PathPolicy({
      roots: [{ path: root, read: true, write: true, label: 'root' }],
      deny: [],
    }),
    limits: DEFAULT_SECURITY_LIMITS,
    mode: 'strict',
    ...options,
  });
}

test('D1: one atomic write flushes the file once and the directory once', async () => {
  const dir = await tempDir('d1-');
  try {
    const target = join(dir, 'a.txt');
    const rec = recorder(target);
    await safeFs(dir, { sync: rec.sync }).writeFileAtomic(
      { path: target, mode: 'write', purpose: 'map' },
      'hello',
    );
    assert.equal(rec.fileCalls.length, 1, 'exactly one file flush');
    assert.equal(rec.directoryCalls.length, 1, 'exactly one directory flush');
    assert.equal(await readFile(target, 'utf8'), 'hello');
  } finally {
    await cleanup(dir);
  }
});

test('D2: the flush order is write -> file -> rename -> directory', async () => {
  const dir = await tempDir('d2-');
  try {
    const target = join(dir, 'b.txt');
    const rec = recorder(target);
    await safeFs(dir, { sync: rec.sync }).writeFileAtomic(
      { path: target, mode: 'write', purpose: 'map' },
      'ordered',
    );

    const [file, directory] = rec.observations;
    assert.ok(file !== undefined && directory !== undefined);
    assert.equal(file.hook, 'file');
    assert.equal(file.tempExists, true, 'the temp file must still exist when its bytes are flushed');
    assert.equal(
      file.targetExists,
      false,
      'the target must NOT exist yet: the name may only appear after the data is durable',
    );
    assert.equal(directory.hook, 'directory');
    assert.equal(directory.targetExists, true, 'the directory flush runs after the rename');
    assert.equal(rec.observations.length, 2);
  } finally {
    await cleanup(dir);
  }
});

test('D3: durability "none" performs no flush at all', async () => {
  const dir = await tempDir('d3-');
  try {
    const target = join(dir, 'c.txt');
    const rec = recorder(target);
    await safeFs(dir, { durability: 'none', sync: rec.sync }).writeFileAtomic(
      { path: target, mode: 'write', purpose: 'map' },
      'unflushed',
    );
    assert.equal(rec.fileCalls.length, 0, 'the option must be live, not a dead field');
    assert.equal(rec.directoryCalls.length, 0);
    assert.equal(await readFile(target, 'utf8'), 'unflushed');
  } finally {
    await cleanup(dir);
  }
});

test('D4: appendFile flushes on the live handle, once per append', async () => {
  const dir = await tempDir('d4-');
  try {
    const target = join(dir, 'events.jsonl');
    let flushes = 0;
    let handleSeen: unknown = undefined;
    const counting: SyncHooks = {
      async file(_path: string, handle) {
        flushes++;
        handleSeen = handle;
      },
      async directory() {
        throw new Error('appendFile must not flush the directory');
      },
    };

    const durable = safeFs(dir, { sync: counting });
    for (let i = 0; i < 3; i++) {
      await durable.appendFile({ path: target, mode: 'write', purpose: 'map' }, `line ${i}\n`);
    }
    assert.equal(flushes, 3, 'one flush per append');
    // The handle matters: reopening by path after `assertUnchanged` could land on a different inode, so the
    // flush would cover a file that was never validated. The hook must receive the open handle.
    assert.notEqual(handleSeen, undefined, 'the flush must run on the live handle, not a reopened path');
  } finally {
    await cleanup(dir);
  }
});

test('D4b: a failing append flush propagates', async () => {
  const dir = await tempDir('d4b-');
  try {
    const target = join(dir, 'events.jsonl');
    const failing: SyncHooks = {
      async file() {
        throw Object.assign(new Error('append flush failed'), { code: 'EIO' });
      },
      async directory() {
        throw new Error('unreachable');
      },
    };
    await assert.rejects(
      () =>
        safeFs(dir, { sync: failing }).appendFile(
          { path: target, mode: 'write', purpose: 'map' },
          'line\n',
        ),
      /append flush failed/,
      'a failed flush must not be swallowed: the caller is told the data is not durable',
    );
  } finally {
    await cleanup(dir);
  }
});

test('D8: appendFile returns only after the flush has completed', async () => {
  const dir = await tempDir('d8-');
  try {
    const target = join(dir, 'events.jsonl');
    // A promise gate rather than a timer: `appendFile` must not resolve while the flush is still in flight.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const gated: SyncHooks = {
      async file() {
        markStarted();
        await gate;
      },
      async directory() {
        throw new Error('unreachable');
      },
    };

    let settled = false;
    const pending = safeFs(dir, { sync: gated })
      .appendFile({ path: target, mode: 'write', purpose: 'map' }, 'gated\n')
      .then(() => {
        settled = true;
      });

    // Wait for the flush to actually begin; the write path has several awaits before it gets there.
    await started;
    assert.equal(settled, false, 'appendFile must not resolve before the flush completes');

    release();
    await pending;
    assert.equal(settled, true, 'once the flush completes, appendFile resolves');
  } finally {
    await cleanup(dir);
  }
});

test('D9: durability "none" skips the flush on both write paths', async () => {
  const dir = await tempDir('d9-');
  try {
    const target = join(dir, 'quiet.txt');
    let fileFlushes = 0;
    let directoryFlushes = 0;
    const counting: SyncHooks = {
      async file() {
        fileFlushes++;
      },
      async directory() {
        directoryFlushes++;
      },
    };

    const fast = safeFs(dir, { durability: 'none', sync: counting });
    await fast.writeFileAtomic({ path: target, mode: 'write', purpose: 'map' }, 'atomic');
    await fast.appendFile({ path: join(dir, 'quiet.jsonl'), mode: 'write', purpose: 'map' }, 'line\n');
    assert.equal(fileFlushes, 0, 'writeFileAtomic must not flush under "none"');
    assert.equal(directoryFlushes, 0, 'writeFileAtomic must not flush the directory under "none"');
  } finally {
    await cleanup(dir);
  }
});

test('D10: appends land in the order they were issued', async () => {
  const dir = await tempDir('d10-');
  try {
    const target = join(dir, 'ordered.jsonl');
    const order: string[] = [];
    const recording: SyncHooks = {
      async file(_path, _handle) {
        order.push('flush');
      },
      async directory() {
        throw new Error('unreachable');
      },
    };

    const fs = safeFs(dir, { sync: recording });
    for (const line of ['a', 'b', 'c']) {
      await fs.appendFile({ path: target, mode: 'write', purpose: 'map' }, `${line}\n`);
    }
    assert.deepEqual(order, ['flush', 'flush', 'flush'], 'one flush per append, in issue order');
    assert.equal(await readFile(target, 'utf8'), 'a\nb\nc\n', 'lines must be appended in order');
  } finally {
    await cleanup(dir);
  }
});

test('D5: a default SafeFs is durable', async () => {
  const dir = await tempDir('d5-');
  try {
    // No `durability` passed: the safe value is the default, so a caller cannot opt into weaker guarantees
    // by forgetting an argument.
    const target = join(dir, 'd.txt');
    const rec = recorder(target);
    const fs = new SafeFs({
      policy: new PathPolicy({
        roots: [{ path: dir, read: true, write: true, label: 'root' }],
        deny: [],
      }),
      limits: DEFAULT_SECURITY_LIMITS,
      mode: 'strict',
      sync: rec.sync,
    });
    await fs.writeFileAtomic({ path: target, mode: 'write', purpose: 'map' }, 'default');
    assert.equal(rec.fileCalls.length, 1);
    assert.equal(rec.directoryCalls.length, 1);
  } finally {
    await cleanup(dir);
  }
});

test('D6: a failing file flush aborts the write and leaves no temporary file', async () => {
  const dir = await tempDir('d6-');
  try {
    const target = join(dir, 'e.txt');
    const failing: SyncHooks = {
      async file() {
        throw Object.assign(new Error('disk on fire'), { code: 'EIO' });
      },
      async directory() {
        throw new Error('unreachable');
      },
    };
    await assert.rejects(
      () => safeFs(dir, { sync: failing }).writeFileAtomic({ path: target, mode: 'write', purpose: 'map' }, 'x'),
      /disk on fire/,
    );
    assert.equal(existsSync(target), false, 'a failed flush must not publish the name');
    // No `.tmp` left behind either: the catch clause removes it.
    const { readdir } = await import('node:fs/promises');
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), []);
  } finally {
    await cleanup(dir);
  }
});

test('D7: an unsupported directory flush degrades instead of failing the write', async () => {
  const dir = await tempDir('d7-');
  try {
    const target = join(dir, 'f.txt');
    // Windows in one line: `EPERM` from the directory flush must not lose a write whose bytes are already down.
    const unsupported: SyncHooks = {
      async file() {},
      async directory() {
        throw Object.assign(new Error('operation not permitted, fsync'), { code: 'EPERM' });
      },
    };
    await safeFs(dir, { sync: unsupported }).writeFileAtomic(
      { path: target, mode: 'write', purpose: 'map' },
      'survived',
    );
    assert.equal(await readFile(target, 'utf8'), 'survived');
  } finally {
    await cleanup(dir);
  }
});
