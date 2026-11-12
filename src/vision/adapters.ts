import type { BaseMap } from '../map/types.ts';
import type { VisionConfig } from '../vision/types.ts';

export type CaptureSource = 'screen-eyes' | 'import';

export interface CaptureFrame {
  readonly pngPath: string;
  readonly width: number;
  readonly height: number;
  readonly t: number;
}

export interface CaptureStatus {
  readonly ok: boolean;
  readonly id: CaptureSource;
  readonly reason?: string;
}

export interface CaptureAdapter {
  readonly id: CaptureSource;
  latestFrame(options?: { windowId?: string }): Promise<CaptureFrame | null>;
  status(): CaptureStatus;
}

export type ReflexActionKind = 'key' | 'mouse' | 'wait' | 'jump_test' | 'interact_test';

export interface ReflexAction {
  readonly kind: ReflexActionKind;
  readonly keys?: readonly string[];
  readonly durationMs?: number;
  readonly at?: readonly [number, number];
  readonly timeoutMs?: number;
}

export interface ReflexResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly reason?: string;
}

export interface ReflexStatus {
  readonly ok: boolean;
  readonly id: 'reflex';
  readonly reason?: string;
}

export interface ReflexAdapter {
  readonly id: 'reflex';
  status(): ReflexStatus;
  execute(action: ReflexAction): Promise<ReflexResult>;
}

export interface CaptureRequest {
  readonly adapter?: CaptureAdapter;
  readonly windowId?: string;
}

export type CaptureOutcome =
  | { readonly ok: true; readonly frame: CaptureFrame; readonly source: CaptureSource }
  | { readonly ok: false; readonly code: 'CAPTURE_UNAVAILABLE'; readonly reason: string };

export type ReflexOutcome =
  | { readonly ok: true; readonly result: ReflexResult }
  | { readonly ok: false; readonly code: 'INPUT_UNAVAILABLE'; readonly reason: string };

export class AdapterError extends Error {
  readonly code: 'CAPTURE_UNAVAILABLE' | 'INPUT_UNAVAILABLE';

  constructor(code: 'CAPTURE_UNAVAILABLE' | 'INPUT_UNAVAILABLE', message: string) {
    super(message);
    this.name = 'AdapterError';
    this.code = code;
  }
}

/**
 * Ask the capture adapter for the newest frame. A missing adapter or a
 * non-ok status degrades to `CAPTURE_UNAVAILABLE`; callers must still allow
 * manual import and route queries.
 */
export async function captureFrame(
  request: CaptureRequest = {},
): Promise<CaptureOutcome> {
  const adapter = request.adapter;
  if (adapter === undefined) {
    return {
      ok: false,
      code: 'CAPTURE_UNAVAILABLE',
      reason: 'no capture adapter configured (manual import still works)',
    };
  }
  const status = adapter.status();
  if (!status.ok) {
    return {
      ok: false,
      code: 'CAPTURE_UNAVAILABLE',
      reason: status.reason ?? `capture adapter ${status.id} is not ready`,
    };
  }
  try {
    const frame = await adapter.latestFrame(
      request.windowId === undefined ? {} : { windowId: request.windowId },
    );
    if (frame === null) {
      return { ok: false, code: 'CAPTURE_UNAVAILABLE', reason: 'no frame available' };
    }
    if (
      !Number.isFinite(frame.width) ||
      !Number.isFinite(frame.height) ||
      frame.width <= 0 ||
      frame.height <= 0
    ) {
      return { ok: false, code: 'CAPTURE_UNAVAILABLE', reason: 'invalid frame size' };
    }
    return { ok: true, frame, source: adapter.id };
  } catch (error) {
    return {
      ok: false,
      code: 'CAPTURE_UNAVAILABLE',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Execute one reflex action; missing adapter or failure maps to `INPUT_UNAVAILABLE`. */
export async function executeReflex(
  adapter: ReflexAdapter | undefined,
  action: ReflexAction,
): Promise<ReflexOutcome> {
  if (adapter === undefined) {
    return {
      ok: false,
      code: 'INPUT_UNAVAILABLE',
      reason: 'no reflex adapter configured (manual import and routing still work)',
    };
  }
  const status = adapter.status();
  if (!status.ok) {
    return {
      ok: false,
      code: 'INPUT_UNAVAILABLE',
      reason: status.reason ?? 'reflex adapter is not ready',
    };
  }
  try {
    const result = await adapter.execute(action);
    if (!result.ok) {
      return {
        ok: false,
        code: 'INPUT_UNAVAILABLE',
        reason: result.reason ?? 'reflex action failed',
      };
    }
    return { ok: true, result };
  } catch (error) {
    return {
      ok: false,
      code: 'INPUT_UNAVAILABLE',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/** In-memory adapter used by tests and dry runs; never touches the OS. */
export class MemoryCaptureAdapter implements CaptureAdapter {
  readonly id: CaptureSource = 'import';
  private readonly frames: CaptureFrame[];

  constructor(frames: readonly CaptureFrame[] = []) {
    this.frames = [...frames];
  }

  status(): CaptureStatus {
    return this.frames.length === 0
      ? { ok: false, id: this.id, reason: 'no frames provided' }
      : { ok: true, id: this.id };
  }

  async latestFrame(): Promise<CaptureFrame | null> {
    return this.frames[this.frames.length - 1] ?? null;
  }
}

export class MemoryReflexAdapter implements ReflexAdapter {
  readonly id = 'reflex' as const;
  readonly actions: ReflexAction[] = [];
  private readonly ok: boolean;

  constructor(ok = true) {
    this.ok = ok;
  }

  status(): ReflexStatus {
    return this.ok ? { ok: true, id: this.id } : { ok: false, id: this.id, reason: 'disabled' };
  }

  async execute(action: ReflexAction): Promise<ReflexResult> {
    this.actions.push(action);
    return { ok: true, result: { executed: action.kind } };
  }
}

/** Import mode is always available: callers declare the file they already have. */
export function importFrame(pngPath: string, width: number, height: number, t: number): CaptureFrame {
  return { pngPath, width, height, t };
}

/** Validate the parts of VisionConfig that a capture pipeline depends on. */
export function captureConfigIssues(config: VisionConfig): string[] {
  const issues: string[] = [];
  if (config.crop.width <= 0 || config.crop.height <= 0) issues.push('crop must be positive');
  if (config.tile.width <= 0 || config.tile.height <= 0) issues.push('tile must be positive');
  if (config.fps <= 0) issues.push('fps must be positive');
  if (config.height <= 0) issues.push('height must be positive');
  return issues;
}

export interface CaptureToVisionOptions {
  readonly map: BaseMap;
  readonly config: VisionConfig;
  readonly adapter?: CaptureAdapter;
}

/**
 * Contract stub: a captured frame is only an input to the existing video/image
 * builders. This function never scans the screen itself.
 */
export async function captureForVision(
  options: CaptureToVisionOptions,
): Promise<CaptureOutcome> {
  const issues = captureConfigIssues(options.config);
  if (issues.length > 0) {
    return { ok: false, code: 'CAPTURE_UNAVAILABLE', reason: issues.join('; ') };
  }
  return captureFrame(
    options.adapter === undefined ? {} : { adapter: options.adapter },
  );
}
