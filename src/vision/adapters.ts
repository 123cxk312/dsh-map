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

/* --------------------------------------------------------------------------
 * Semantic annotation
 *
 * A `CaptureFrame` is pixels; it says nothing about what is in them. The visual
 * module is being built separately, so this is the seam it writes to: it reports
 * what it *saw*, in screen pixels, and the map builder owns the projection into
 * map tiles (which needs the map's calibration matrix).
 *
 * Keeping the split at pixels is deliberate. Detection happens in image space,
 * calibration lives in the map, and mixing the two would put a coordinate
 * transform inside the detector where it cannot be checked against the map's own
 * `coord.calibration`.
 * ------------------------------------------------------------------------ */

/** A pixel-space rectangle: `[x, y, width, height]`, origin at the top-left. */
export type PixelBox = readonly [number, number, number, number];

/**
 * One detected ladder.
 *
 * Only two-way ladders are modelled. A one-way rule would need a direction per
 * tile and a planner that reads it; neither exists, and pretending otherwise
 * would make `nav` claim a route the game does not allow.
 */
export interface LadderObservation {
  /** Where the ladder is, in the frame's pixel space. */
  readonly box: PixelBox;
  /**
   * Detector confidence, 0..1.
   *
   * The builder decides what to do with it; this layer only reports it, so the
   * thresholds can change without re-running detection.
   */
  readonly confidence: number;
}

/** A region the detector believes is impassable, used to cross-check walkable. */
export interface BlockerObservation {
  readonly box: PixelBox;
  readonly kind: 'wall' | 'void' | 'unknown';
  readonly confidence: number;
}

/**
 * Everything the visual module reports about one frame.
 *
 * `frame` is echoed so an annotation is self-describing: a consumer can tell
 * which pixels the boxes refer to without holding a separate map of frames.
 */
export interface CaptureAnnotation {
  readonly frame: CaptureFrame;
  readonly ladders: readonly LadderObservation[];
  readonly blockers?: readonly BlockerObservation[];
}

/**
 * Confidence bands for turning detections into map data.
 *
 * - `auto` — written without review.
 * - `review` — written but flagged, so `mapforge verify` can list it.
 * - `reject` — dropped; too weak to act on.
 *
 * These are policy, not detection: the annotator reports every box with its
 * score and the builder applies the bands.
 */
export const ANNOTATION_CONFIDENCE = {
  auto: 0.75,
  review: 0.5,
} as const;

/** How one observation was classified. */
export type AnnotationVerdict = 'auto' | 'review' | 'reject';

/**
 * Classify one confidence score.
 *
 * @param confidence - detector score, 0..1.
 * @returns the band the builder applies.
 */
export function annotationVerdict(confidence: number): AnnotationVerdict {
  if (confidence >= ANNOTATION_CONFIDENCE.auto) return 'auto';
  if (confidence >= ANNOTATION_CONFIDENCE.review) return 'review';
  return 'reject';
}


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
