export type AccessMode = 'read' | 'write' | 'list' | 'stat';
export type FsPurpose = 'map' | 'visual' | 'config' | 'input' | 'temp' | 'audit';

export type FsErrorCode =
  | 'FS_DENIED_READ'
  | 'FS_DENIED_WRITE'
  | 'FS_OUTSIDE_ROOT'
  | 'FS_SYMLINK_ESCAPE'
  | 'FS_SECRET_DENIED'
  | 'FS_UNSUPPORTED_PATH'
  | 'FS_APPROVAL_REQUIRED'
  | 'FS_APPROVAL_UNAVAILABLE'
  | 'FS_TOO_LARGE'
  | 'FS_UNSUPPORTED_TYPE'
  | 'FS_HARD_LINK';

export const SECURITY_AUDIT_DIR = '.audit';

/** True when any path segment is the audit directory (case-insensitive). */
export function isAuditPath(path: string): boolean {
  return path
    .split(/[\\/]+/)
    .some((segment) => segment.toLowerCase() === SECURITY_AUDIT_DIR);
}

export interface RootGrant {
  readonly path: string;
  readonly read: boolean;
  readonly write: boolean;
  readonly label?: string;
}

export interface SecurityLimits {
  readonly maxReadBytes: number;
  readonly maxWriteBytes: number;
  readonly maxImportBytes: number;
  readonly maxImagePixels: number;
  readonly maxMapTiles: number;
  readonly maxFilesPerDir: number;
  readonly maxVideoFrames: number;
  readonly maxVideoDurationSec: number;
}

export interface AuditConfig {
  readonly enabled: boolean;
  readonly file: string;
  readonly redactPaths: boolean;
  readonly maxBytes: number;
  readonly maxFiles: number;
  /** Record allowed read/stat/list events. Denials, degradations and writes are always recorded. */
  readonly read: boolean;
}

export interface SecurityConfig {
  readonly mode: 'strict' | 'ask' | 'permissive';
  readonly roots: readonly RootGrant[];
  readonly inputRoots: readonly string[];
  readonly deny: readonly string[];
  readonly limits: SecurityLimits;
  readonly audit: AuditConfig;
}

/** Tool-execution fields needed by the approval seam; keeps security independent of the tool layer. */
export interface AccessContext {
  readonly toolName?: string;
  readonly callId?: string;
  readonly agent?: unknown;
  readonly signal?: AbortSignal;
}

export interface AccessRequest {
  readonly path: string;
  readonly mode: AccessMode;
  readonly purpose: FsPurpose;
  readonly base?: string;
  readonly required?: boolean;
  readonly maxBytes?: number;
  readonly reason?: string;
  readonly context?: AccessContext;
}

export interface ResolvedPath {
  readonly realPath: string;
  readonly root: string;
  readonly rootLabel?: string;
  readonly relative: string;
  readonly mode: AccessMode;
}

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly normalized: string;
  readonly root?: RootGrant;
  readonly relative?: string;
  readonly code?: FsErrorCode;
  readonly reason?: string;
}

export class FsDeniedError extends Error {
  readonly code: FsErrorCode;
  readonly path: string;
  readonly root?: string;

  constructor(code: FsErrorCode, path: string, message: string, root?: string) {
    super(message);
    this.name = 'FsDeniedError';
    this.code = code;
    this.path = path;
    if (root !== undefined) this.root = root;
  }
}
