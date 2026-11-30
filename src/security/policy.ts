import { realpathSync } from 'node:fs';
import * as nodePath from 'node:path';
import type { AccessMode, PolicyDecision, RootGrant } from './types.ts';
import { FsDeniedError } from './types.ts';

const RESERVED_DEVICE_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
  'CONIN$',
  'CONOUT$',
  'CLOCK$',
]);

const GLOB_CACHE = new Map<string, RegExp>();

export interface PathPolicyOptions {
  readonly roots: readonly RootGrant[];
  readonly inputRoots?: readonly string[];
  readonly deny?: readonly string[];
  readonly platform?: NodeJS.Platform;
  /**
   * Resolve an existing path to its long form. Injected so a test can simulate a machine whose
   * profile directory has an 8.3 short name without needing one on the test volume.
   */
  readonly realpath?: (path: string) => string;
}

function globToRegExp(pattern: string, caseInsensitive: boolean): RegExp {
  const key = `${caseInsensitive ? 'i' : 's'}:${pattern}`;
  const cached = GLOB_CACHE.get(key);
  if (cached !== undefined) return cached;

  let source = '^';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        index++;
        if (pattern[index + 1] === '/') {
          index++;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  source += '$';
  const regex = new RegExp(source, caseInsensitive ? 'i' : '');
  GLOB_CACHE.set(key, regex);
  return regex;
}

export class PathPolicy {
  private readonly pathImpl: typeof nodePath.win32;
  private readonly platform: NodeJS.Platform;
  private readonly deny: readonly string[];
  private readonly realpath: (path: string) => string;
  private roots: RootGrant[];
  private readonly oneShot = new Map<string, RootGrant[]>();

  constructor(options: PathPolicyOptions) {
    this.platform = options.platform ?? process.platform;
    this.pathImpl = this.platform === 'win32' ? nodePath.win32 : nodePath.posix;
    this.deny = (options.deny ?? []).map((pattern) => pattern.replace(/\\/g, '/'));
    this.realpath = options.realpath ?? ((path) => realpathSync.native(path));
    this.roots = [];
    for (const grant of options.roots) this.addRoot(grant);
    for (const root of options.inputRoots ?? []) {
      this.addRoot({ path: root, read: true, write: false, label: 'input' });
    }
  }

  normalize(input: string, base?: string): string {
    if (typeof input !== 'string' || input.length === 0) {
      throw new FsDeniedError('FS_UNSUPPORTED_PATH', input, 'empty path');
    }
    if (input.includes('\0')) {
      throw new FsDeniedError('FS_UNSUPPORTED_PATH', input, 'path contains NUL');
    }

    if (input !== input.trim()) {
      throw new FsDeniedError(
        'FS_UNSUPPORTED_PATH',
        input,
        'leading or trailing whitespace is not supported',
      );
    }
    const raw = input;
    if (raw.length === 0) {
      throw new FsDeniedError('FS_UNSUPPORTED_PATH', input, 'empty path');
    }

    if (this.platform === 'win32') {
      if (/^[\\/]{2}/.test(raw)) {
        throw new FsDeniedError('FS_UNSUPPORTED_PATH', raw, 'UNC and device paths are not supported');
      }
      if (/^[A-Za-z]:[^\\/]/.test(raw)) {
        throw new FsDeniedError('FS_UNSUPPORTED_PATH', raw, 'drive-relative paths are not supported');
      }
    }

    const basePath = base === undefined ? process.cwd() : this.pathImpl.resolve(base);
    const normalized = this.pathImpl.resolve(basePath, raw);
    // A `~1`-style segment may be an 8.3 short name the OS itself produced. Expanding the part of
    // the path that already exists keeps the check aimed at names the caller introduces. The value
    // itself is returned unchanged: `SafeFs` resolves it with `realpath` afterwards and needs the
    // junction inside the root to remain visible as a junction (that is the escape it detects).
    const checked =
      this.platform === 'win32' && /~[0-9A-Za-z]/.test(normalized)
        ? this.canonicalizeExistingPrefix(normalized)
        : normalized;
    this.assertSupported(raw, checked);
    return normalized;
  }

  isWithin(root: string, target: string): boolean {
    return this.matchingRootPath(root, target) !== undefined;
  }

  matchDeny(relativePath: string): string | undefined {
    const relative = relativePath.replace(/\\/g, '/');
    const name = this.pathImpl.basename(relativePath);
    for (const pattern of this.deny) {
      const regex = globToRegExp(pattern, this.platform === 'win32');
      const target = pattern.includes('/') ? relative : name;
      if (regex.test(target)) return pattern;
    }
    return undefined;
  }

  decide(normalized: string, mode: AccessMode, callId?: string): PolicyDecision {
    const root =
      this.findRoot(this.roots, normalized) ??
      (callId === undefined ? undefined : this.findRoot(this.oneShot.get(callId) ?? [], normalized));
    const rootPath = root === undefined ? undefined : this.matchingRootPath(root.path, normalized);
    const relative =
      rootPath === undefined ? undefined : this.pathImpl.relative(rootPath, normalized) || '.';
    const denied =
      root === undefined
        ? (this.matchDeny(normalized.replace(/\\/g, '/')) ??
          this.matchDeny(this.pathImpl.basename(normalized)))
        : this.matchDeny(relative ?? this.pathImpl.basename(normalized));
    if (denied !== undefined) {
      return {
        allowed: false,
        normalized,
        ...(root === undefined ? {} : { root }),
        ...(relative === undefined ? {} : { relative }),
        code: 'FS_SECRET_DENIED',
        reason: `denied by ${denied}`,
      };
    }

    if (root === undefined) {
      return {
        allowed: false,
        normalized,
        code: 'FS_OUTSIDE_ROOT',
        reason: 'path is outside every allowed root',
      };
    }

    if (mode === 'write' && !root.write) {
      return {
        allowed: false,
        normalized,
        root,
        ...(relative === undefined ? {} : { relative }),
        code: 'FS_DENIED_WRITE',
        reason: `write is not allowed for ${root.label ?? root.path}`,
      };
    }
    if (mode !== 'write' && !root.read) {
      return {
        allowed: false,
        normalized,
        root,
        ...(relative === undefined ? {} : { relative }),
        code: 'FS_DENIED_READ',
        reason: `read is not allowed for ${root.label ?? root.path}`,
      };
    }

    return {
      allowed: true,
      normalized,
      root,
      ...(relative === undefined ? {} : { relative }),
    };
  }

  addRoot(grant: RootGrant): void {
    const path = this.normalize(grant.path, process.cwd());
    this.roots.push({
      path,
      read: grant.read,
      write: grant.write,
      ...(grant.label === undefined ? {} : { label: grant.label }),
    });
    this.roots.sort((a, b) => b.path.length - a.path.length);
  }

  addOneShotGrant(callId: string, root: string): void {
    const path = this.normalize(root, process.cwd());
    const grants = this.oneShot.get(callId) ?? [];
    if (!grants.some((grant) => this.caseFold(grant.path) === this.caseFold(path))) {
      grants.push({ path, read: true, write: false, label: 'approval' });
      grants.sort((a, b) => b.path.length - a.path.length);
      this.oneShot.set(callId, grants);
    }
  }

  clearOneShotGrants(callId: string): void {
    this.oneShot.delete(callId);
  }

  snapshot(): readonly RootGrant[] {
    return [...this.roots];
  }

  private findRoot(roots: readonly RootGrant[], target: string): RootGrant | undefined {
    return roots.find((grant) => this.isWithin(grant.path, target));
  }

  private caseFold(value: string): string {
    return this.platform === 'win32' ? value.toLowerCase() : value;
  }

  private isWithinPath(root: string, target: string): boolean {
    const foldedRoot = this.caseFold(root);
    const foldedTarget = this.caseFold(target);
    const relativePath = this.pathImpl.relative(foldedRoot, foldedTarget);
    return (
      relativePath === '' ||
      (relativePath !== '..' &&
        !relativePath.startsWith(`..${this.pathImpl.sep}`) &&
        !this.pathImpl.isAbsolute(relativePath))
    );
  }

  /** Returns the original or canonical root that contains the target. */
  private matchingRootPath(root: string, target: string): string | undefined {
    if (this.isWithinPath(root, target)) return root;
    const canonical = this.canonicalRoot(root);
    if (canonical !== root && this.isWithinPath(canonical, target)) return canonical;
    return undefined;
  }

  private readonly canonicalCache = new Map<string, string>();

  private canonicalRoot(path: string): string {
    const cached = this.canonicalCache.get(path);
    if (cached !== undefined) return cached;
    // Use the existing-prefix form rather than a bare `realpath`: the store root often does not
    // exist yet on first write, and a short profile directory would then leave root and target in
    // two different forms.
    let canonical = path;
    try {
      canonical = this.canonicalizeExistingPrefix(path);
    } catch {
      canonical = path;
    }
    this.canonicalCache.set(path, canonical);
    return canonical;
  }

  /**
   * Expand 8.3 short names in the part of `path` that already exists.
   *
   * `assertSupported` rejects `~1`-style segments because a short name can alias a protected file
   * (`CREDEN~1.YAM` → `.credentials.yaml`). Applying that rule to the whole absolute path also
   * rejected the machine's own profile: GitHub's Windows runner puts `%TEMP%` under
   * `C:\Users\RUNNER~1\…`, so every file operation failed with `FS_UNSUPPORTED_PATH` (311 test
   * failures on 2026-11-30). Canonicalising the existing prefix keeps the rule aimed at names the
   * caller introduces instead of rejecting a path the OS already resolved.
   *
   * @param path - an absolute, normalised Windows path.
   * @returns the path with its longest existing ancestor replaced by its long form.
   */
  private canonicalizeExistingPrefix(path: string): string {
    let current = path;
    const tail: string[] = [];
    for (;;) {
      try {
        const real = this.realpath(current).replace(/^\\\\\?\\/, '');
        return tail.length === 0 ? real : this.pathImpl.join(real, ...tail.reverse());
      } catch {
        const parent = this.pathImpl.dirname(current);
        // Nothing on this path exists (an unmapped drive): leave it for the caller to fail later.
        if (parent === current) return path;
        tail.push(this.pathImpl.basename(current));
        current = parent;
      }
    }
  }

  private assertSupported(raw: string, normalized: string): void {
    if (this.platform !== 'win32') return;

    const parsedRoot = this.pathImpl.parse(normalized).root;
    if (parsedRoot.startsWith('\\\\')) {
      throw new FsDeniedError('FS_UNSUPPORTED_PATH', raw, 'UNC roots are not supported');
    }

    const rest = normalized.slice(parsedRoot.length);
    const segments = rest.split(/[\\/]+/).filter((segment) => segment.length > 0);
    for (const segment of segments) {
      if (segment.endsWith('.') || segment.endsWith(' ')) {
        throw new FsDeniedError('FS_UNSUPPORTED_PATH', raw, `trailing dot or space in ${segment}`);
      }
      if (segment.includes(':')) {
        throw new FsDeniedError('FS_UNSUPPORTED_PATH', raw, `alternate data stream in ${segment}`);
      }
      if (/~[0-9A-Za-z]/.test(segment)) {
        throw new FsDeniedError('FS_UNSUPPORTED_PATH', raw, `8.3 short name in ${segment}`);
      }
      const stem = (segment.replace(/^\.+/, '').split('.')[0] ?? '').trim().toUpperCase();
      if (RESERVED_DEVICE_NAMES.has(stem)) {
        throw new FsDeniedError('FS_UNSUPPORTED_PATH', raw, `reserved device name ${segment}`);
      }
    }
  }
}
