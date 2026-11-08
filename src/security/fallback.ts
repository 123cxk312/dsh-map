export const UNSAFE_FS_REQUIRED = 'ERR_UNSAFE_FS_REQUIRED';

export class UnsafeFsRequiredError extends Error {
  readonly code = UNSAFE_FS_REQUIRED;

  constructor(api: string) {
    super(`${api} requires a SafeFs instance (${UNSAFE_FS_REQUIRED})`);
    this.name = 'UnsafeFsRequiredError';
  }
}

export interface UnsafeFallbackOptions {
  readonly allowUnsafeFallback?: boolean;
}

/** Test runs and explicit dev callers may opt into native fs fallbacks. */
export function unsafeFallbackAllowed(options: UnsafeFallbackOptions = {}): boolean {
  return options.allowUnsafeFallback === true || process.env.NODE_ENV === 'test';
}

export function assertSafeFsOrFallback(
  safeFs: unknown,
  api: string,
  options: UnsafeFallbackOptions = {},
): void {
  if (safeFs !== undefined) return;
  if (unsafeFallbackAllowed(options)) return;
  throw new UnsafeFsRequiredError(api);
}
