/**
 * Plugin configuration: shape, validation, and the two display modes.
 *
 * DSH merges plugin config from the bundle patch plus user overrides, so a typo
 * or a stale value reaches `apply()` as-is. The first implementation accepted
 * whatever it got and silently fell back to defaults, which turns a
 * configuration mistake into "the plugin does nothing and says nothing".
 *
 * Everything here therefore **fails loudly**: invalid input throws with the
 * offending field named, and nothing is coerced. `apply()` is the one place
 * that decides what a bad config means for the Host (refuse to load).
 */

/** Map ids are the same shape the store enforces; config must not be looser. */
const MAP_ID = /^[a-z0-9][a-z0-9_]*$/;

/**
 * Display density.
 *
 * - `lite` — the everyday page: overview and maps only.
 * - `advanced` — adds import, conflicts/rollback, and diagnostics.
 *
 * The mode is a UI concern: it never changes what the Host exposes or what the
 * tools can do.
 */
export type DisplayMode = 'lite' | 'advanced';

export const DISPLAY_MODES: readonly DisplayMode[] = ['lite', 'advanced'];

/** Tabs each mode renders, in navigation order. */
export const MODE_TABS: Record<DisplayMode, readonly string[]> = {
  lite: ['overview', 'maps'],
  advanced: ['overview', 'maps', 'import', 'history', 'diagnostics'],
};

export interface MapPluginConfig {
  /** Store root; `DSH_MAP_ROOT` still wins when set. */
  root?: string;
  /** Default map id for `map`/`nav` calls that omit `map`. */
  defaultMap?: string;
  /** Initial display density; the settings page can change it at runtime. */
  mode?: DisplayMode;
  /** SafeFs limits, roots, deny list, and audit settings. */
  security?: Record<string, unknown>;
}

/** A config that passed validation, with defaults resolved. */
export interface ResolvedPluginConfig {
  readonly root?: string;
  readonly defaultMap?: string;
  readonly mode: DisplayMode;
  readonly security?: Record<string, unknown>;
}

export class ConfigError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`dsh-map config: ${field} ${message}`);
    this.name = 'ConfigError';
    this.field = field;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Validate and normalize one plugin config.
 *
 * Unknown keys are rejected rather than ignored: a misspelled option that the
 * Host silently drops is indistinguishable from an option that does not exist.
 *
 * @param input - raw config as the Loader handed it over.
 * @returns the resolved config, with `mode` defaulted to `lite`.
 * @throws {ConfigError} naming the first offending field.
 */
export function resolvePluginConfig(input: unknown): ResolvedPluginConfig {
  if (input === undefined || input === null) return { mode: 'lite' };
  if (!isPlainObject(input)) {
    throw new ConfigError('(root)', 'must be a plain object');
  }

  const known = new Set(['root', 'defaultMap', 'mode', 'security']);
  for (const key of Object.keys(input)) {
    if (!known.has(key)) {
      throw new ConfigError(key, `is not a known option (expected one of: ${[...known].join(', ')})`);
    }
  }

  const root = optionalString(input, 'root');
  if (root !== undefined) {
    // The store resolves and confines every path itself; this only rejects the
    // shapes that can never be a directory.
    if (root.trim().length === 0) throw new ConfigError('root', 'must not be empty');
    if (root.includes('\0')) throw new ConfigError('root', 'must not contain a NUL byte');
  }

  const defaultMap = optionalString(input, 'defaultMap');
  if (defaultMap !== undefined && !MAP_ID.test(defaultMap)) {
    throw new ConfigError('defaultMap', `must match ${String(MAP_ID)} (got ${JSON.stringify(defaultMap)})`);
  }

  const mode = input.mode === undefined ? 'lite' : input.mode;
  if (typeof mode !== 'string' || !DISPLAY_MODES.includes(mode as DisplayMode)) {
    throw new ConfigError(
      'mode',
      `must be one of: ${DISPLAY_MODES.join(', ')} (got ${JSON.stringify(input.mode)})`,
    );
  }

  let security: Record<string, unknown> | undefined;
  if (input.security !== undefined) {
    if (!isPlainObject(input.security)) {
      throw new ConfigError('security', 'must be a plain object');
    }
    security = input.security;
  }

  return {
    ...(root === undefined ? {} : { root }),
    ...(defaultMap === undefined ? {} : { defaultMap }),
    mode: mode as DisplayMode,
    ...(security === undefined ? {} : { security }),
  };
}

function optionalString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new ConfigError(key, `must be a string (got ${typeof value})`);
  }
  return value;
}
