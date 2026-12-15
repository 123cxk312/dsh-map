import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { link, mkdir, readFile, readdir, rename as fsRename, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanup, tempDir } from './helpers.ts';
import { createJsonlAuditSink } from '../src/security/audit.ts';
import type { ApprovalBridge } from '../src/security/approval.ts';
import { DEFAULT_DENY_PATTERNS, resolveSecurityConfig } from '../src/security/config.ts';
import { DEFAULT_SECURITY_LIMITS } from '../src/security/limits.ts';
import { PathPolicy } from '../src/security/policy.ts';
import { SafeFs } from '../src/security/safe-fs.ts';
import { FsDeniedError } from '../src/security/types.ts';

function denied(code: string) {
  return (error: unknown): boolean => error instanceof FsDeniedError && error.code === code;
}

interface Setup {
  readonly dir: string;
  readonly workspace: string;
  readonly outside: string;
  readonly policy: PathPolicy;
  readonly safe: SafeFs;
}

async function setup(): Promise<Setup> {
  const dir = await tempDir();
  const workspace = join(dir, 'workspace');
  const outside = join(dir, 'outside');
  await mkdir(workspace);
  await mkdir(outside);
  await writeFile(join(workspace, 'ok.txt'), 'hello');
  await writeFile(join(workspace, 'big.txt'), 'x'.repeat(32));
  await writeFile(join(workspace, 'auth.json'), '{}');
  await writeFile(join(outside, 'secret.txt'), 'outside');
  const policy = new PathPolicy({
    roots: [{ path: workspace, read: true, write: true, label: 'workspace' }],
    deny: DEFAULT_DENY_PATTERNS,
    platform: process.platform,
  });
  const safe = new SafeFs({
    policy,
    limits: { ...DEFAULT_SECURITY_LIMITS, maxReadBytes: 16 },
    mode: 'strict',
  });
  return { dir, workspace, outside, policy, safe };
}

test('reads inside the workspace and denies outside reads and writes', async () => {
  const { dir, workspace, outside, safe } = await setup();
  try {
    assert.equal(
      await safe.readText({ path: join(workspace, 'ok.txt'), mode: 'read', purpose: 'map' }),
      'hello',
    );

    await assert.rejects(
      () => safe.readText({ path: join(outside, 'secret.txt'), mode: 'read', purpose: 'map' }),
      denied('FS_OUTSIDE_ROOT'),
    );
    await assert.rejects(
      () =>
        safe.writeFileAtomic(
          { path: join(outside, 'new.txt'), mode: 'write', purpose: 'map' },
          'no',
        ),
      denied('FS_OUTSIDE_ROOT'),
    );
  } finally {
    await cleanup(dir);
  }
});

test('denies secrets even inside an allowed root', async () => {
  const { dir, workspace, safe } = await setup();
  try {
    await assert.rejects(
      () => safe.readText({ path: join(workspace, 'auth.json'), mode: 'read', purpose: 'map' }),
      denied('FS_SECRET_DENIED'),
    );
  } finally {
    await cleanup(dir);
  }
});

test('enforces read size limits and returns undefined for optional reads', async () => {
  const { dir, workspace, safe } = await setup();
  try {
    await assert.rejects(
      () => safe.readText({ path: join(workspace, 'big.txt'), mode: 'read', purpose: 'map' }),
      denied('FS_TOO_LARGE'),
    );
    await assert.rejects(
      () =>
        safe.readText({
          path: join(workspace, 'big.txt'),
          mode: 'read',
          purpose: 'map',
          maxBytes: 1024,
        }),
      denied('FS_TOO_LARGE'),
    );
    await assert.rejects(
      () =>
        safe.createReadStream({
          path: join(workspace, 'big.txt'),
          mode: 'read',
          purpose: 'map',
        }),
      denied('FS_TOO_LARGE'),
    );
    assert.equal(
      await safe.tryReadFile({
        path: join(workspace, 'missing.txt'),
        mode: 'read',
        purpose: 'map',
      }),
      undefined,
    );
  } finally {
    await cleanup(dir);
  }
});

test('writes atomically and leaves no temp files', async () => {
  const { dir, workspace, safe } = await setup();
  try {
    const target = join(workspace, 'out.txt');
    await safe.writeFileAtomic({ path: target, mode: 'write', purpose: 'map' }, 'written');
    assert.equal(await readFile(target, 'utf8'), 'written');
    const entries = await readdir(workspace);
    assert.ok(entries.includes('out.txt'));
    assert.ok(!entries.some((entry) => entry.endsWith('.tmp')), entries.join(','));
  } finally {
    await cleanup(dir);
  }
});

test('limits directory entry counts', async () => {
  const { dir, workspace } = await setup();
  try {
    const many = join(workspace, 'many');
    await mkdir(many);
    await writeFile(join(many, 'a.txt'), 'a');
    await writeFile(join(many, 'b.txt'), 'b');
    await writeFile(join(many, 'c.txt'), 'c');

    const policy = new PathPolicy({
      roots: [{ path: workspace, read: true, write: true, label: 'workspace' }],
      deny: DEFAULT_DENY_PATTERNS,
      platform: process.platform,
    });
    const safe = new SafeFs({
      policy,
      limits: { ...DEFAULT_SECURITY_LIMITS, maxFilesPerDir: 2 },
      mode: 'strict',
    });
    await assert.rejects(
      () => safe.readdir({ path: many, mode: 'list', purpose: 'map' }),
      denied('FS_TOO_LARGE'),
    );
  } finally {
    await cleanup(dir);
  }
});

test('refuses to remove a granted root', async () => {
  const { dir, workspace, safe } = await setup();
  try {
    await assert.rejects(
      () =>
        safe.remove(
          { path: workspace, mode: 'write', purpose: 'map' },
          { recursive: true },
        ),
      denied('FS_DENIED_WRITE'),
    );
    assert.ok((await readdir(workspace)).includes('ok.txt'));
  } finally {
    await cleanup(dir);
  }
});

test('reads hard-linked files but still refuses to write them', async (t) => {
  const { dir, workspace, safe } = await setup();
  try {
    const source = join(workspace, 'ok.txt');
    const hardLink = join(workspace, 'ok-hard.txt');
    try {
      await link(source, hardLink);
    } catch {
      t.skip('hard links are not permitted');
      return;
    }
    // pnpm links every installed file back to its content-addressable store, so
    // nlink > 1 is the normal state of a published package. Reads must work.
    const text = await safe.readText({ path: hardLink, mode: 'read', purpose: 'map' });
    assert.equal(text, 'hello');

    // Writes stay refused: a reader must not be able to rewrite the file another
    // tree owns through the shared inode.
    await assert.rejects(
      () => safe.appendFile({ path: hardLink, mode: 'write', purpose: 'map' }, 'x'),
      denied('FS_HARD_LINK'),
    );
  } finally {
    await cleanup(dir);
  }
});

test('canonicalizes a junction root before containment checks', async (t) => {
  const dir = await tempDir();
  try {
    const real = join(dir, 'real');
    const link = join(dir, 'link');
    await mkdir(real);
    await writeFile(join(real, 'a.txt'), 'a');
    try {
      await symlink(real, link, 'junction');
    } catch {
      t.skip('junction creation is not permitted');
      return;
    }
    const policy = new PathPolicy({
      roots: [{ path: link, read: true, write: true, label: 'workspace' }],
      deny: DEFAULT_DENY_PATTERNS,
      platform: process.platform,
    });
    const safe = new SafeFs({
      policy,
      limits: { ...DEFAULT_SECURITY_LIMITS },
      mode: 'strict',
    });
    assert.equal(
      await safe.readText({ path: join(link, 'a.txt'), mode: 'read', purpose: 'map' }),
      'a',
    );
  } finally {
    await cleanup(dir);
  }
});

test('rejects symlink and junction escapes', async (t) => {
  const { dir, workspace, outside, safe } = await setup();
  try {
    const link = join(workspace, 'link');
    try {
      await symlink(outside, link, 'junction');
    } catch {
      t.skip('junction creation is not permitted');
      return;
    }
    await assert.rejects(
      () => safe.readText({ path: join(link, 'secret.txt'), mode: 'read', purpose: 'map' }),
      denied('FS_SYMLINK_ESCAPE'),
    );
  } finally {
    await cleanup(dir);
  }
});

test('approval grants a directory for one tool call only', async () => {
  const { dir, outside, policy } = await setup();
  try {
    await writeFile(join(outside, 'a.txt'), 'a');
    await writeFile(join(outside, 'b.txt'), 'b');

    let allow = true;
    let calls = 0;
    const approval: ApprovalBridge = {
      async request() {
        calls++;
        return allow ? 'allowed-once' : 'rejected';
      },
    };
    const safe = new SafeFs({
      policy,
      limits: { ...DEFAULT_SECURITY_LIMITS, maxReadBytes: 16 },
      mode: 'ask',
      approval,
    });
    const context = { callId: 'call-1', toolName: 'map' };

    const entries = await safe.readdir({
      path: outside,
      mode: 'list',
      purpose: 'input',
      context,
    });
    assert.ok(entries.some((entry) => entry.name === 'a.txt'));
    assert.equal(calls, 1);

    assert.equal(
      await safe.readText({
        path: join(outside, 'a.txt'),
        mode: 'read',
        purpose: 'input',
        context,
      }),
      'a',
    );
    assert.equal(calls, 1);

    safe.release('call-1');
    allow = false;
    await assert.rejects(
      () =>
        safe.readText({
          path: join(outside, 'b.txt'),
          mode: 'read',
          purpose: 'input',
          context,
        }),
      denied('FS_DENIED_READ'),
    );
    assert.equal(calls, 2);
  } finally {
    await cleanup(dir);
  }
});

test('audit records denials without leaking absolute paths', async () => {
  const { dir, workspace, outside, policy } = await setup();
  try {
    const auditFile = join(dir, '.audit', 'security.jsonl');
    const audit = createJsonlAuditSink(auditFile, {
      redactPaths: true,
      maxBytes: 1024 * 1024,
      maxFiles: 3,
    });
    const safe = new SafeFs({
      policy,
      limits: { ...DEFAULT_SECURITY_LIMITS, maxReadBytes: 16 },
      mode: 'strict',
      audit,
    });

    await assert.rejects(
      () => safe.readText({ path: join(outside, 'secret.txt'), mode: 'read', purpose: 'map' }),
      denied('FS_OUTSIDE_ROOT'),
    );
    await safe.readText({ path: join(workspace, 'ok.txt'), mode: 'read', purpose: 'map' });

    const lines = (await readFile(auditFile, 'utf8')).trim().split(/\r?\n/);
    assert.ok(lines.length >= 2);
    const deniedLine = lines.find((line) => line.includes('"decision":"deny"'));
    assert.ok(deniedLine);
    assert.ok(!deniedLine.includes(outside), deniedLine);
    const event = JSON.parse(deniedLine) as { pathHash?: string; root?: string };
    assert.ok(event.pathHash);
    assert.ok(!event.root?.includes(outside));

    const allowedLine = lines.find((line) => line.includes('"decision":"allow"'));
    assert.ok(allowedLine);
    assert.ok(!allowedLine.includes(workspace), allowedLine);
  } finally {
    await cleanup(dir);
  }
});

/**
 * End-to-end: the shipped deny list is what `SafeFs` actually consults.
 *
 * The policy test proves the patterns match; this proves the filesystem layer uses them, which is the only
 * claim that matters for a store that could otherwise resolve into `.git` or `node_modules`.
 */
test('the shipped deny list is enforced through SafeFs', async (t) => {
  const dir = await tempDir();
  try {
    const workspace = join(dir, 'workspace');
    await mkdir(join(workspace, '.git'), { recursive: true });
    await mkdir(join(workspace, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(workspace, '.git', 'config'), 'secret');
    await writeFile(join(workspace, 'node_modules', 'pkg', 'index.js'), 'module');
    await writeFile(join(workspace, 'saveFile.ts'), 'export const saveFile = 1;');

    const fs = new SafeFs({
      policy: new PathPolicy({
        roots: [{ path: workspace, read: true, write: true, label: 'workspace' }],
        deny: DEFAULT_DENY_PATTERNS,
      }),
      limits: DEFAULT_SECURITY_LIMITS,
      mode: 'strict',
    });

    for (const relative of ['.git/config', 'node_modules/pkg/index.js']) {
      await assert.rejects(
        () => fs.readText({ path: join(workspace, relative), mode: 'read', purpose: 'map' }),
        (error: unknown) => {
          assert.ok(error instanceof FsDeniedError, `${relative} must be denied by the filesystem layer`);
          assert.equal(error.code, 'FS_SECRET_DENIED');
          return true;
        },
      );
    }

    // And the relaxation holds at this layer too: a source file named after saves is readable.
    assert.equal(
      await fs.readText({ path: join(workspace, 'saveFile.ts'), mode: 'read', purpose: 'map' }),
      'export const saveFile = 1;',
    );
  } finally {
    await cleanup(dir);
    void t;
  }
});

/** A SafeFs over the same workspace with an injected rename, for the transient-failure tests. */
function safeWithRename(
  workspace: string,
  renameFile: (from: string, to: string) => Promise<void>,
): SafeFs {
  return new SafeFs({
    policy: new PathPolicy({
      roots: [{ path: workspace, read: true, write: true, label: 'workspace' }],
      deny: DEFAULT_DENY_PATTERNS,
    }),
    limits: DEFAULT_SECURITY_LIMITS,
    mode: 'strict',
    renameFile,
  });
}

function transient(code: string): Error & { code: string } {
  return Object.assign(new Error(`${code}: transient rename failure`), { code });
}

test('a transient EPERM during rename is retried and the write succeeds', async () => {
  const { dir, workspace } = await setup();
  try {
    let attempts = 0;
    const safe = safeWithRename(workspace, async (from, to) => {
      attempts += 1;
      if (attempts < 3) throw transient('EPERM');
      await fsRename(from, to);
    });

    const target = join(workspace, 'retry.txt');
    await safe.writeFileAtomic({ path: target, mode: 'write', purpose: 'map' }, 'retried');

    assert.equal(attempts, 3, 'two transient failures then success');
    assert.equal(await readFile(target, 'utf8'), 'retried');
    assert.deepEqual(
      (await readdir(workspace)).filter((name) => name.endsWith('.tmp')),
      [],
      'no temporary file may remain',
    );
  } finally {
    await cleanup(dir);
  }
});

test('rename retries are bounded and the temporary file is cleaned up', async () => {
  const { dir, workspace } = await setup();
  try {
    let attempts = 0;
    const safe = safeWithRename(workspace, async () => {
      attempts += 1;
      throw transient('EPERM');
    });

    await assert.rejects(
      () => safe.writeFileAtomic({ path: join(workspace, 'never.txt'), mode: 'write', purpose: 'map' }, 'x'),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'EPERM');
        return true;
      },
    );
    assert.equal(attempts, 4, 'one initial attempt plus three retries');
    assert.deepEqual(
      (await readdir(workspace)).filter((name) => name.endsWith('.tmp')),
      [],
      'the catch must remove the temporary file after the final failure',
    );
  } finally {
    await cleanup(dir);
  }
});

test('a non-transient rename error is not retried', async () => {
  const { dir, workspace } = await setup();
  try {
    let attempts = 0;
    const safe = safeWithRename(workspace, async () => {
      attempts += 1;
      throw transient('EACCES');
    });

    await assert.rejects(
      () => safe.writeFileAtomic({ path: join(workspace, 'denied.txt'), mode: 'write', purpose: 'map' }, 'x'),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'EACCES');
        return true;
      },
    );
    assert.equal(attempts, 1, 'EACCES is a real denial and must fail immediately');
  } finally {
    await cleanup(dir);
  }
});

test('audit.read: false silences allowed reads but keeps denials and writes', async () => {
  const { dir, workspace, outside, policy } = await setup();
  try {
    const auditFile = join(dir, '.audit', 'security.jsonl');
    const audit = createJsonlAuditSink(auditFile, {
      redactPaths: true,
      maxBytes: 1024 * 1024,
      maxFiles: 3,
    });
    const safe = new SafeFs({
      policy,
      limits: { ...DEFAULT_SECURITY_LIMITS, maxReadBytes: 16 },
      mode: 'strict',
      audit,
      auditRead: false,
    });

    await safe.readText({ path: join(workspace, 'ok.txt'), mode: 'read', purpose: 'map' });
    await safe.readdir({ path: workspace, mode: 'list', purpose: 'map' });
    assert.equal(existsSync(auditFile), false, 'allowed reads must not create the audit file');

    await assert.rejects(
      () => safe.readText({ path: join(outside, 'secret.txt'), mode: 'read', purpose: 'map' }),
      denied('FS_OUTSIDE_ROOT'),
    );
    await safe.writeFileAtomic(
      { path: join(workspace, 'new.txt'), mode: 'write', purpose: 'map' },
      'data',
    );

    const events = (await readFile(auditFile, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { op: string; decision: string });
    assert.ok(events.some((e) => e.decision === 'deny'), 'deny must still be recorded');
    assert.ok(
      events.some((e) => e.op === 'write' && e.decision === 'allow'),
      'write allow must still be recorded',
    );
    assert.equal(
      events.some(
        (e) => ['read', 'stat', 'list'].includes(e.op) && e.decision === 'allow',
      ),
      false,
      'allowed reads must stay out of the log',
    );
  } finally {
    await cleanup(dir);
  }
});

test('audit.read defaults to true, and resolveSecurityConfig honours an explicit false', async () => {
  const dir = await tempDir();
  try {
    assert.equal(resolveSecurityConfig({ storeRoot: dir }).audit.read, true);
    assert.equal(
      resolveSecurityConfig({ storeRoot: dir, audit: { read: false } }).audit.read,
      false,
    );
    // Default SafeFs still records an allowed read.
    const auditFile = join(dir, '.audit', 'security.jsonl');
    const audit = createJsonlAuditSink(auditFile, {
      redactPaths: true,
      maxBytes: 1024 * 1024,
      maxFiles: 3,
    });
    const policy = new PathPolicy({
      roots: [{ path: dir, read: true, write: true, label: 'workspace' }],
      deny: DEFAULT_DENY_PATTERNS,
      platform: process.platform,
    });
    const safe = new SafeFs({ policy, limits: DEFAULT_SECURITY_LIMITS, mode: 'strict', audit });
    await writeFile(join(dir, 'a.txt'), 'a');
    await safe.readText({ path: join(dir, 'a.txt'), mode: 'read', purpose: 'map' });
    const text = await readFile(auditFile, 'utf8');
    assert.ok(text.includes('"decision":"allow"'));
  } finally {
    await cleanup(dir);
  }
});
