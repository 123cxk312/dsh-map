import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANNOTATION_CONFIDENCE,
  annotationVerdict,
  type CaptureAnnotation,
  type LadderObservation,
} from '../src/vision/adapters.ts';

/**
 * The visual-module seam.
 *
 * Detection is being built separately, so this file pins the contract it writes
 * to. Two decisions are worth defending, because changing either one later would
 * silently misplace ladders on the map:
 *
 * 1. Observations are in **screen pixels**, not map tiles. Detection happens in
 *    image space and the projection into tiles needs the map's calibration; a
 *    detector that guessed tile coordinates would bypass that check.
 * 2. Confidence is reported per observation and classified here, so the policy
 *    bands can change without re-running detection.
 */

function ladder(confidence: number): LadderObservation {
  return { box: [10, 20, 30, 40], confidence };
}

test('confidence bands split at the documented thresholds', () => {
  assert.equal(ANNOTATION_CONFIDENCE.auto, 0.75);
  assert.equal(ANNOTATION_CONFIDENCE.review, 0.5);

  assert.equal(annotationVerdict(1), 'auto');
  assert.equal(annotationVerdict(0.75), 'auto', 'the auto band includes its threshold');
  assert.equal(annotationVerdict(0.7499), 'review');
  assert.equal(annotationVerdict(0.5), 'review', 'the review band includes its threshold');
  assert.equal(annotationVerdict(0.4999), 'reject');
  assert.equal(annotationVerdict(0), 'reject');
});

test('an annotation is self-describing about the pixels it refers to', () => {
  const annotation: CaptureAnnotation = {
    frame: { pngPath: 'shots/0001.png', width: 1920, height: 1080, t: 12.5 },
    ladders: [ladder(0.9)],
  };
  // The frame travels with the boxes, so a consumer never has to pair two
  // records to know what the coordinates mean.
  assert.equal(annotation.frame.width, 1920);
  assert.equal(annotation.ladders.length, 1);
  assert.deepEqual(annotation.ladders[0]!.box, [10, 20, 30, 40]);
  // Blockers are optional: a detector that only finds ladders is still valid.
  assert.equal(annotation.blockers, undefined);
});

test('a box is four pixel numbers, including zero-sized detections', () => {
  // A zero-height box is a plausible detector mistake; the contract must be able
  // to carry it so the builder can reject it explicitly rather than crash.
  const degenerate: LadderObservation = { box: [5, 5, 0, 0], confidence: 0.6 };
  assert.equal(degenerate.box.length, 4);
  assert.equal(degenerate.box.every((value) => Number.isFinite(value)), true);
});

test('every observation carries its own confidence', () => {
  // One frame can mix strong and weak detections; a single global score would
  // force the builder to accept all of them or none.
  const annotation: CaptureAnnotation = {
    frame: { pngPath: 'shots/0002.png', width: 800, height: 600, t: 0 },
    ladders: [ladder(0.95), ladder(0.6), ladder(0.2)],
  };
  const verdicts = annotation.ladders.map((item) => annotationVerdict(item.confidence));
  assert.deepEqual(verdicts, ['auto', 'review', 'reject']);
});
