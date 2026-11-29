import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * P2.5-fix, F2: the pixel-level solver must be marked as no longer the main path.
 *
 * This is a documentation assertion, which is unusual — but the reason it is tested is concrete.
 * P2.5's failure mode was not a wrong number, it was that everyone (including the implementer)
 * believed the grey-pixel correlation surface measured the map. A future engineer reading
 * `solveGlobalPose` without the marker would make the same mistake, so the marker's presence is
 * part of the contract rather than a comment.
 */

test('every exported pixel-level entry point carries a @deprecated marker', () => {
  const source = readFileSync('src/image/interpret/pose.ts', 'utf8');
  const count = source.match(/@deprecated/g)?.length ?? 0;
  assert.ok(count >= 4, `expected at least 4 @deprecated markers, found ${String(count)}`);

  // Each marker must name the replacement measurement, not just say "old".
  const markers = source.match(/@deprecated[^*]*(?:\*(?!\/)[^*]*)*/g) ?? [];
  for (const marker of markers) {
    assert.match(marker, /greenShare/, `marker does not name the replacement: ${marker.slice(0, 80)}`);
  }
});

test('the marker names the four functions that matter', () => {
  const source = readFileSync('src/image/interpret/pose.ts', 'utf8');
  // Find each declaration and check a @deprecated appears in the comment block immediately above.
  const declarations: Array<{ name: string; pattern: RegExp }> = [
    { name: 'correlateFrames', pattern: /export function correlateFrames\(/ },
    { name: 'correlateFramesPeaks', pattern: /export function correlateFramesPeaks\(/ },
    { name: 'solveGlobalPose', pattern: /export function solveGlobalPose\(/ },
    { name: 'Peak', pattern: /export interface Peak \{/ },
  ];

  for (const { name, pattern } of declarations) {
    const match = pattern.exec(source);
    assert.ok(match !== null, `${name} not found`);
    const before = source.slice(0, match!.index);
    // The doc block ends at the last `*/` before the declaration.
    const docStart = before.lastIndexOf('/**');
    const docEnd = before.lastIndexOf('*/');
    assert.ok(docStart >= 0 && docEnd > docStart, `${name} has no doc block`);
    const doc = before.slice(docStart, docEnd);
    assert.match(doc, /@deprecated/, `${name} is missing @deprecated`);
  }
});
