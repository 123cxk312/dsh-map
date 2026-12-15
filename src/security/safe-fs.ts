import { createHash, randomUUID } from 'node:crypto';
import type { ReadStream } from 'node:fs';
import type { Dirent, Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import {
  access,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AuditEvent, AuditSink } from './audit.ts';
import type { ApprovalBridge } from './approval.ts';
import { PathPolicy } from './policy.ts';
import type {
  AccessRequest,
  FsErrorCode,
  ResolvedPath,
  SecurityLimits,
} from './types.ts';
import { FsDeniedError } from './types.ts';

export interface SafeFsOptions {
  readonly policy: PathPolicy;
  readonly limits: SecurityLimits;
  readonly mode?: 'strict' | 'ask' | 'permissive';
  readonly audit?: AuditSink;
  /** Record allowed read/stat/list events. Denials, degradations and writes are always recorded. */
  readonly auditRead?: boolean;
  readonly approval?: ApprovalBridge;
  /**
   * Whether writes are flushed to the storage device before they are reported as done.
   *
   * Defaults to `'fsync'`. The safe default must not depend on a caller remembering to turn it on; tests that
   * measure raw throughput opt out explicitly with `'none'`.
   */
  readonly durability?: 'fsync' | 'none';
  /**
   * Injection point for the two flush operations, so a test can observe their order.
   *
   * `file` must run while the temporary file still exists and the target does not; `directory` runs after the
   * rename. Tests substitute recorders here rather than inferring the sequence from timing.
   */
  readonly sync?: SyncHooks;
  /**
   * Replace one path with another. Injectable so a test can reproduce the transient EPERM Windows
   * antivirus returns while it holds the temporary file open during an atomic replace.
   */
  readonly renameFile?: (from: string, to: string) => Promise<void>;
}

/**
 * The two fsyncs an atomic write needs.
 *
 * Split into file and directory because they have different failure modes: the file flush is what makes the
 * bytes durable and must never be skipped, while the directory flush is the one that cannot work on Windows.
 */
export interface SyncHooks {
  /**
   * Flush a file's data.
   *
   * `handle` is supplied when the caller already has the file open. Flushing through that handle is the only
   * way to guarantee the bytes just written are the bytes being flushed: reopening by path can land on a
   * different inode if the file was replaced between the write and the flush.
   */
  file(path: string, handle?: FileHandle): Promise<void>;
  directory(path: string): Promise<void>;
}

/** Flush a file's data to the device, reusing an open handle when one is given. */
async function syncFile(path: string, existing?: FileHandle): Promise<void> {
  if (existing !== undefined) {
    await existing.sync();
    return;
  }
  const handle = await open(path, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Flush a directory entry, where the platform supports it.
 *
 * On POSIX this is what makes a `rename` durable: without it the new name can be lost even though the data
 * behind it survived. On Windows, `open(dir, 'r')` + `sync()` fails with `EPERM`; `'r+'` succeeds but does not
 * flush directory entries. Windows therefore gets file-data durability (the equivalent of `FlushFileBuffers`)
 * and nothing more — the rename itself relies on NTFS's own journal.
 *
 * Failures are swallowed on purpose. The bytes are already durable by the time this runs, and refusing a write
 * because a directory could not be flushed would turn a weaker guarantee on one platform into a data-loss bug
 * on that platform.
 */
async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') {
    throw Object.assign(new Error('directory fsync is not available on win32'), { code: 'EPERM' });
  }
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const DEFAULT_SYNC: SyncHooks = {
  file: syncFile,
  directory: syncDirectory,
};

/** The directory-flush errors that mean "this platform cannot do it", not "this write failed". */
const DIRECTORY_SYNC_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EINVAL', 'EBADF', 'EISDIR', 'EACCES']);
/** Allowed events of these ops are what `audit.read: false` suppresses; everything else is kept. */
const READ_ONLY_OPS = new Set(['read', 'stat', 'list']);

/**
 * Transient rename failures on Windows: antivirus and the indexer can hold the temporary file for a
 * few milliseconds. Only these two codes are retried; EACCES/ENOENT are real denials or real races
 * and must surface immediately.
 */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY']);
const RENAME_RETRY_DELAYS_MS = [10, 25, 50] as const;

export class SafeFs {
  private readonly policy: PathPolicy;
  private readonly limits: SecurityLimits;
  private readonly mode: 'strict' | 'ask' | 'permissive';
  private readonly audit: AuditSink | undefined;
  private readonly auditRead: boolean;
  private readonly approval: ApprovalBridge | undefined;
  private readonly durability: 'fsync' | 'none';
  private readonly sync: SyncHooks;
  private readonly renameFile: (from: string, to: string) => Promise<void>;

  constructor(options: SafeFsOptions) {
    this.policy = options.policy;
    this.limits = options.limits;
    this.mode = options.mode ?? 'strict';
    this.audit = options.audit;
    this.auditRead = options.auditRead ?? true;
    this.approval = options.approval;
    this.durability = options.durability ?? 'fsync';
    this.sync = options.sync ?? DEFAULT_SYNC;
    this.renameFile = options.renameFile ?? rename;
  }

  async resolve(request: AccessRequest): Promise<ResolvedPath> {
    const normalized = this.policy.normalize(request.path, request.base);
    const callId = request.context?.callId;
    const initial = this.policy.decide(normalized, request.mode, callId);
    const realPath = await this.realPathAllowMissing(normalized);
    const actual = this.policy.decide(realPath, request.mode, callId);

    if (initial.allowed && actual.allowed) {
      await this.assertNoSymlinkComponents(actual.root!.path, realPath);
      this.logAllow(request, {
        realPath,
        root: actual.root!.path,
        ...(actual.root!.label === undefined ? {} : { rootLabel: actual.root!.label }),
        relative: actual.relative ?? '.',
        mode: request.mode,
      });
      return {
        realPath,
        root: actual.root!.path,
        ...(actual.root!.label === undefined ? {} : { rootLabel: actual.root!.label }),
        relative: actual.relative ?? '.',
        mode: request.mode,
      };
    }

    if (initial.code === 'FS_SECRET_DENIED' || actual.code === 'FS_SECRET_DENIED') {
      const code: FsErrorCode = 'FS_SECRET_DENIED';
      this.logDeny(request, normalized, code, initial.root?.path, initial.relative);
      throw new FsDeniedError(code, normalized, initial.reason ?? actual.reason ?? 'path is denied');
    }

    if (initial.allowed && !actual.allowed) {
      const code: FsErrorCode = 'FS_SYMLINK_ESCAPE';
      this.logDeny(request, realPath, code, initial.root?.path, initial.relative);
      throw new FsDeniedError(
        code,
        realPath,
        'path escapes an allowed root through a symlink or junction',
        initial.root?.path,
      );
    }

    if (request.mode !== 'write' && request.purpose === 'input' && this.mode === 'ask') {
      return this.askApproval(realPath, request);
    }

    if (this.mode === 'permissive' && request.mode !== 'write') {
      const root = dirname(realPath);
      const relativePath = basename(realPath);
      this.logDeny(request, realPath, actual.code ?? 'FS_OUTSIDE_ROOT', root, relativePath, 'degrade');
      return { realPath, root, relative: relativePath, mode: request.mode };
    }

    const code = actual.code ?? initial.code ?? 'FS_OUTSIDE_ROOT';
    this.logDeny(request, normalized, code, actual.root?.path, actual.relative);
    throw new FsDeniedError(code, normalized, actual.reason ?? initial.reason ?? 'path is not allowed');
  }

  async readFile(request: AccessRequest): Promise<Buffer> {
    const resolved = await this.resolve({ ...request, mode: 'read' });
    const handle = await open(resolved.realPath, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new FsDeniedError('FS_UNSUPPORTED_TYPE', resolved.realPath, 'not a regular file');
      }
      this.assertHardLink(info, resolved, 'read');
      const max = Math.min(
        request.maxBytes ?? this.limits.maxReadBytes,
        this.limits.maxReadBytes,
      );
      if (info.size > max) {
        throw new FsDeniedError(
          'FS_TOO_LARGE',
          resolved.realPath,
          `file is ${info.size} bytes, limit is ${max}`,
          resolved.root,
        );
      }
      await this.assertUnchanged(resolved, info);
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

  async tryReadFile(request: AccessRequest): Promise<Buffer | undefined> {
    try {
      return await this.readFile(request);
    } catch (error) {
      if (error instanceof FsDeniedError) {
        this.log({
          level: 'warn',
          tool: request.context?.toolName,
          callId: request.context?.callId,
          op: 'read',
          decision: 'degrade',
          code: error.code,
          root: error.root,
          pathHash: this.pathHash(error.path),
        });
        return undefined;
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        this.log({
          level: 'warn',
          tool: request.context?.toolName,
          callId: request.context?.callId,
          op: 'read',
          decision: 'degrade',
          pathHash: this.pathHash(request.path),
        });
        return undefined;
      }
      throw error;
    }
  }

  async readText(request: AccessRequest, encoding: BufferEncoding = 'utf8'): Promise<string> {
    return (await this.readFile(request)).toString(encoding);
  }

  async readdir(request: AccessRequest): Promise<Dirent[]> {
    const resolved = await this.resolve({ ...request, mode: 'list' });
    const info = await stat(resolved.realPath);
    if (!info.isDirectory()) {
      throw new FsDeniedError('FS_UNSUPPORTED_TYPE', resolved.realPath, 'not a directory');
    }
    const entries = await readdir(resolved.realPath, { withFileTypes: true });
    if (entries.length > this.limits.maxFilesPerDir) {
      throw new FsDeniedError(
        'FS_TOO_LARGE',
        resolved.realPath,
        `directory has ${entries.length} entries, limit is ${this.limits.maxFilesPerDir}`,
        resolved.root,
      );
    }
    return entries;
  }

  async stat(request: AccessRequest): Promise<Stats> {
    const resolved = await this.resolve({ ...request, mode: 'stat' });
    return stat(resolved.realPath);
  }

  /**
   * Rename with a small bounded retry for the two transient Windows codes. The bytes are already
   * durable by the time this runs, so retrying the name swap cannot duplicate or lose data: a rename
   * either happens or it does not. Bounded at 4 attempts / ~85 ms so a real denial still fails fast.
   */
  private async renameWithRetry(from: string, to: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.renameFile(from, to);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === undefined || !RENAME_RETRY_CODES.has(code) || attempt >= RENAME_RETRY_DELAYS_MS.length) {
          throw error;
        }
        await sleep(RENAME_RETRY_DELAYS_MS[attempt]!);
      }
    }
  }

  async writeFileAtomic(request: AccessRequest, data: string | Uint8Array): Promise<void> {
    const resolved = await this.resolve({ ...request, mode: 'write' });
    const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
    if (bytes > this.limits.maxWriteBytes) {
      throw new FsDeniedError(
        'FS_TOO_LARGE',
        resolved.realPath,
        `write is ${bytes} bytes, limit is ${this.limits.maxWriteBytes}`,
        resolved.root,
      );
    }
    const directory = dirname(resolved.realPath);
    await mkdir(directory, { recursive: true });
    const temp = join(directory, `.${basename(resolved.realPath)}.${process.pid}.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, data);
      // Order matters: the temporary file's bytes must be durable *before* the name becomes visible. A rename
      // that lands first would expose a name that can point at unwritten data after a power loss.
      if (this.durability === 'fsync') await this.sync.file(temp);
      await this.renameWithRetry(temp, resolved.realPath);
      if (this.durability === 'fsync') await this.syncDirectoryBestEffort(directory);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Append-only write used by the event log; never truncates or replaces the file. */
  async appendFile(request: AccessRequest, data: string | Uint8Array): Promise<void> {
    const resolved = await this.resolve({ ...request, mode: 'write' });
    const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
    if (bytes > this.limits.maxWriteBytes) {
      throw new FsDeniedError(
        'FS_TOO_LARGE',
        resolved.realPath,
        `append is ${bytes} bytes, limit is ${this.limits.maxWriteBytes}`,
        resolved.root,
      );
    }
    const directory = dirname(resolved.realPath);
    await mkdir(directory, { recursive: true });
    const handle = await open(resolved.realPath, 'a');
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new FsDeniedError('FS_UNSUPPORTED_TYPE', resolved.realPath, 'not a regular file');
      }
      this.assertHardLink(info, resolved, 'write');
      await this.assertUnchanged(resolved, info);
      const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
      await handle.write(buffer);
      if (this.durability === 'fsync') {
        // Flush through the open handle, not by path: `assertUnchanged` above validated *this* inode, and a
        // reopen could land on a different one if the file were replaced in between. One flush per append; the
        // `finally` below closes the handle.
        await this.sync.file(resolved.realPath, handle);
        return;
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async mkdir(request: AccessRequest): Promise<void> {
    const resolved = await this.resolve({ ...request, mode: 'write' });
    await mkdir(resolved.realPath, { recursive: true });
  }

  async remove(
    request: AccessRequest,
    options: { recursive?: boolean; force?: boolean } = {},
  ): Promise<void> {
    const resolved = await this.resolve({ ...request, mode: 'write' });
    if (resolved.relative === '.' || resolved.realPath === resolved.root) {
      throw new FsDeniedError(
        'FS_DENIED_WRITE',
        resolved.realPath,
        'refusing to remove a granted root',
        resolved.root,
      );
    }
    await rm(resolved.realPath, {
      recursive: options.recursive ?? false,
      force: options.force ?? false,
    });
  }

  async createReadStream(request: AccessRequest): Promise<ReadStream> {
    const resolved = await this.resolve({ ...request, mode: 'read' });
    const handle = await open(resolved.realPath, 'r');
    let handedOff = false;
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new FsDeniedError('FS_UNSUPPORTED_TYPE', resolved.realPath, 'not a regular file');
      }
      this.assertHardLink(info, resolved, 'read');
      if (info.size > this.limits.maxReadBytes) {
        throw new FsDeniedError(
          'FS_TOO_LARGE',
          resolved.realPath,
          `file is ${info.size} bytes, limit is ${this.limits.maxReadBytes}`,
          resolved.root,
        );
      }
      await this.assertUnchanged(resolved, info);
      handedOff = true;
      return handle.createReadStream();
    } finally {
      if (!handedOff) await handle.close();
    }
  }

  async exists(request: AccessRequest): Promise<boolean> {
    try {
      const resolved = await this.resolve({ ...request, mode: 'stat' });
      await access(resolved.realPath);
      return true;
    } catch (error) {
      if (error instanceof FsDeniedError) return false;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  release(callId: string): void {
    this.policy.clearOneShotGrants(callId);
  }

  /** Record a security decision from a caller that is not performing a file operation. */
  record(event: Omit<AuditEvent, 'ts'>): void {
    this.log(event);
  }

  /**
   * Flush the directory entry after a rename, tolerating platforms that cannot.
   *
   * Windows cannot do this at all (`open(dir,'r')` + `sync()` → `EPERM`; `'r+'` succeeds but does not flush
   * directory entries). That is a property of the platform, not a decision this write made, so it is not written
   * to the audit log: the audit's `degrade` channel means "a gate was bypassed", and flooding it once per write
   * would both drown that signal and make callers count platform noise as a security event.
   *
   * The weaker guarantee is documented where it belongs instead — on {@link syncDirectory} and in the README —
   * and any error that is *not* a recognised "unsupported" code still propagates, because that one might mean
   * the data is not durable.
   */
  private async syncDirectoryBestEffort(directory: string): Promise<void> {
    try {
      await this.sync.directory(directory);
    } catch (error) {
      // A test-supplied hook may throw a bare Error; treat only recognised platform codes as "unsupported".
      const code = (error as NodeJS.ErrnoException).code;
      if (code === undefined || !DIRECTORY_SYNC_UNSUPPORTED.has(code)) throw error;
    }
  }

  private assertHardLink(
    info: Stats,
    resolved: ResolvedPath,
    access: 'read' | 'write',
  ): void {
    // A content-addressed store (pnpm links every installed file back to its own
    // store) is a legitimate source of nlink > 1, and bundled maps are read-only
    // assets. Hard links stay refused for writes so a reader cannot rewrite a file
    // another tree owns; refusing reads broke every pnpm install.
    if (access === 'write' && info.isFile() && info.nlink > 1) {
      throw new FsDeniedError(
        'FS_HARD_LINK',
        resolved.realPath,
        `hard-linked file is not writable (nlink=${info.nlink})`,
        resolved.root,
      );
    }
  }

  private async assertUnchanged(resolved: ResolvedPath, opened: Stats): Promise<void> {
    const currentPath = await realpath(resolved.realPath);
    if (!this.samePath(currentPath, resolved.realPath)) {
      throw new FsDeniedError(
        'FS_SYMLINK_ESCAPE',
        resolved.realPath,
        'path changed between resolution and open',
        resolved.root,
      );
    }
    const current = await stat(resolved.realPath);
    if (
      opened.ino !== 0 &&
      current.ino !== 0 &&
      (opened.ino !== current.ino || opened.dev !== current.dev)
    ) {
      throw new FsDeniedError(
        'FS_SYMLINK_ESCAPE',
        resolved.realPath,
        'file identity changed after open',
        resolved.root,
      );
    }
  }

  private samePath(left: string, right: string): boolean {
    return process.platform === 'win32'
      ? left.toLowerCase() === right.toLowerCase()
      : left === right;
  }

  private async askApproval(realPath: string, request: AccessRequest): Promise<ResolvedPath> {
    const callId = request.context?.callId;
    if (callId === undefined) {
      throw new FsDeniedError(
        'FS_APPROVAL_UNAVAILABLE',
        realPath,
        'approval requires a tool call id',
      );
    }
    if (this.approval === undefined) {
      throw new FsDeniedError(
        'FS_APPROVAL_UNAVAILABLE',
        realPath,
        'no approval service is available',
      );
    }
    const outcome = await this.approval.request({
      path: realPath,
      reason: request.reason ?? `read ${request.purpose} input`,
      ...(request.context?.toolName === undefined ? {} : { toolName: request.context.toolName }),
      callId,
      ...(request.context?.agent === undefined ? {} : { agent: request.context.agent }),
      ...(request.context?.signal === undefined ? {} : { signal: request.context.signal }),
    });
    if (outcome === 'unavailable') {
      throw new FsDeniedError(
        'FS_APPROVAL_UNAVAILABLE',
        realPath,
        'no approval service is available',
      );
    }
    if (outcome !== 'allowed-once') {
      throw new FsDeniedError('FS_DENIED_READ', realPath, `approval ${outcome}`);
    }

    // Grant both spellings of the same path. `SafeFs` checks the lexical form before resolving and
    // the realpath form after; on a profile whose directory has an 8.3 short name the two differ,
    // and a grant stored only as the long form leaves the lexical check ungranted — which asks the
    // user a second time for one file. Both grants are scoped to this single call id.
    this.policy.addOneShotGrant(callId, realPath);
    this.policy.addOneShotGrant(callId, this.policy.normalize(request.path, request.base));
    const decision = this.policy.decide(realPath, request.mode, callId);
    if (!decision.allowed) {
      throw new FsDeniedError(
        decision.code ?? 'FS_DENIED_READ',
        realPath,
        decision.reason ?? 'approval grant did not apply',
      );
    }
    await this.assertNoSymlinkComponents(decision.root!.path, realPath);
    const resolved: ResolvedPath = {
      realPath,
      root: decision.root!.path,
      ...(decision.root!.label === undefined ? {} : { rootLabel: decision.root!.label }),
      relative: decision.relative ?? '.',
      mode: request.mode,
    };
    this.logAllow(request, resolved);
    return resolved;
  }

  private async realPathAllowMissing(path: string): Promise<string> {
    try {
      return await realpath(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(path);
      if (parent === path) throw error;
      const realParent = await this.realPathAllowMissing(parent);
      return join(realParent, basename(path));
    }
  }

  private async assertNoSymlinkComponents(root: string, target: string): Promise<void> {
    const relativePath = relative(root, target);
    if (relativePath === '' || relativePath.startsWith('..')) return;
    let current = root;
    for (const part of relativePath.split(sep)) {
      current = join(current, part);
      let info;
      try {
        info = await lstat(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      if (info.isSymbolicLink()) {
        throw new FsDeniedError(
          'FS_SYMLINK_ESCAPE',
          current,
          'symlink or junction inside an allowed root',
          root,
        );
      }
    }
  }

  private logAllow(request: AccessRequest, resolved: ResolvedPath): void {
    this.log({
      level: 'info',
      tool: request.context?.toolName,
      callId: request.context?.callId,
      op: request.mode,
      decision: 'allow',
      root: resolved.root,
      ...(resolved.rootLabel === undefined ? {} : { rootLabel: resolved.rootLabel }),
      relative: resolved.relative,
      pathHash: this.pathHash(resolved.realPath),
    });
  }

  private logDeny(
    request: AccessRequest,
    path: string,
    code: FsErrorCode,
    root?: string,
    relativePath?: string,
    decision: 'deny' | 'degrade' = 'deny',
  ): void {
    this.log({
      level: decision === 'deny' ? 'warn' : 'info',
      tool: request.context?.toolName,
      callId: request.context?.callId,
      op: request.mode,
      decision,
      code,
      ...(root === undefined ? {} : { root }),
      ...(code === 'FS_SECRET_DENIED' || relativePath === undefined
        ? {}
        : { relative: relativePath }),
      pathHash: this.pathHash(path),
    });
  }

  private log(event: Omit<AuditEvent, 'ts'>): void {
    // `audit.read: false` only silences successful reads. Denials, degradations and
    // every mutating op (write/mkdir/append/remove) are still recorded — turning the
    // read noise off must not turn the security events off with it.
    if (!this.auditRead && event.decision === 'allow' && READ_ONLY_OPS.has(event.op)) return;
    this.audit?.write({ ts: new Date().toISOString(), ...event });
  }

  private pathHash(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 16);
  }
}
