import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createJsonlAuditSink } from './audit.ts';
import type { AuditSink } from './audit.ts';
import type { ApprovalBridge } from './approval.ts';
import { DEFAULT_SECURITY_LIMITS } from './limits.ts';
import { PathPolicy } from './policy.ts';
import { SafeFs } from './safe-fs.ts';
import type { SyncHooks } from './safe-fs.ts';
import type { AuditConfig, RootGrant, SecurityConfig, SecurityLimits } from './types.ts';
import { SECURITY_AUDIT_DIR } from './types.ts';

export const DEFAULT_DENY_PATTERNS: readonly string[] = [
  '**/.dsh-dev/.credentials.yaml',
  '**/.credentials.yaml',
  '**/credentials.json',
  '**/auth.json',
  '**/.env',
  '**/.env.*',
  '**/*.pem',
  '**/*.key',
  '**/*.p12',
  '**/*.sav',
  // Save files, narrowed to the shapes a game save actually takes. The previous `**/save*` also denied
  // `save.ts` and `saveFile.ts` — source files this project has to be able to read. The cost is that
  // `saveFile.ts`-style names are no longer guarded; that is the one deliberate relaxation here.
  '**/save',
  '**/save.json',
  '**/save_*.json',
  '**/saves/**',
  '**/*.dpapi',
  '**/secrets.dpapi',
  '**/.audit/**',
  // A repository and its dependencies are never map data. Both forms are needed: `**/.git/**` matches the
  // contents, while the bare `**/.git` matches the directory itself, which `readdir`/`remove` address.
  '**/.git/**',
  '**/.git',
  '**/node_modules/**',
  '**/node_modules',
  '**/id_rsa',
  '**/id_ed25519',
  '**/.npmrc',
  '**/.netrc',
];

export interface SecurityConfigInput {
  readonly storeRoot: string;
  readonly configRoot?: string;
  readonly mode?: SecurityConfig['mode'];
  readonly roots?: readonly RootGrant[];
  readonly inputRoots?: readonly string[];
  readonly deny?: readonly string[];
  readonly limits?: Partial<SecurityLimits>;
  readonly audit?: Partial<AuditConfig>;
}

export function resolveSecurityConfig(input: SecurityConfigInput): SecurityConfig {
  const storeRoot = resolve(input.storeRoot);
  const configRoot =
    input.configRoot === undefined
      ? join(dirname(storeRoot), 'config')
      : resolve(input.configRoot);
  const roots =
    input.roots ??
    [
      { path: storeRoot, read: true, write: true, label: 'workspace' },
      { path: configRoot, read: true, write: false, label: 'plugin-config' },
    ];
  const auditFile = resolve(
    storeRoot,
    input.audit?.file ?? join(SECURITY_AUDIT_DIR, 'security.jsonl'),
  );
  const auditRelative = relative(storeRoot, auditFile);
  if (auditRelative.startsWith('..') || isAbsolute(auditRelative)) {
    throw new Error('security.audit.file must stay inside the store root');
  }

  return {
    mode: input.mode ?? 'ask',
    roots,
    inputRoots: input.inputRoots ?? [],
    deny: input.deny ?? DEFAULT_DENY_PATTERNS,
    limits: { ...DEFAULT_SECURITY_LIMITS, ...input.limits },
    audit: {
      enabled: true,
      redactPaths: true,
      maxBytes: 10 * 1024 * 1024,
      maxFiles: 5,
      ...input.audit,
      file: auditFile,
    },
  };
}

export interface CreateSafeFsOptions {
  readonly approval?: ApprovalBridge;
  readonly audit?: AuditSink;
  /** Defaults to `'fsync'`; see {@link SafeFsOptions.durability}. */
  readonly durability?: 'fsync' | 'none';
  /** Test seam for observing flush order; see {@link SafeFsOptions.sync}. */
  readonly sync?: SyncHooks;
}

/** Library/test default: workspace read/write, config read-only, audit disabled. */
export function createDefaultSafeFs(
  storeRoot: string,
  options: { audit?: boolean; durability?: 'fsync' | 'none'; sync?: SyncHooks } = {},
): SafeFs {
  return createSafeFs(
    resolveSecurityConfig({
      storeRoot,
      audit: { enabled: options.audit ?? false },
    }),
    {
      ...(options.durability === undefined ? {} : { durability: options.durability }),
      ...(options.sync === undefined ? {} : { sync: options.sync }),
    },
  );
}

export function createSafeFs(
  config: SecurityConfig,
  options: CreateSafeFsOptions = {},
): SafeFs {
  const audit =
    options.audit ??
    (config.audit.enabled
      ? createJsonlAuditSink(config.audit.file, {
          redactPaths: config.audit.redactPaths,
          maxBytes: config.audit.maxBytes,
          maxFiles: config.audit.maxFiles,
        })
      : undefined);
  const policy = new PathPolicy({
    roots: config.roots,
    inputRoots: config.inputRoots,
    deny: config.deny,
  });
  return new SafeFs({
    policy,
    limits: config.limits,
    mode: config.mode,
    ...(audit === undefined ? {} : { audit }),
    ...(options.approval === undefined ? {} : { approval: options.approval }),
    ...(options.durability === undefined ? {} : { durability: options.durability }),
    ...(options.sync === undefined ? {} : { sync: options.sync }),
  });
}
