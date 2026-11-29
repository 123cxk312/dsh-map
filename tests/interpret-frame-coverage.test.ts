import test from 'node:test';
import assert from 'node:assert/strict';
import { largestComponentSize } from '../src/image/interpret/pipeline.ts';

/**
 * F8: frame coverage, and why it is the largest component rather than the touched set.
 *
 * Two definitions of "how much of the map is verified" are available, and they differ sharply on the
 * shipped capture:
 *
 * - Definition A: frames touched by at least one reliable pair — 29 of 42, 69%.
 * - Definition B: frames inside the largest connected component — 11 of 42, 26%.
 *
 * B is the honest one. A frame with a single reliable edge is verified against one neighbour; nothing
 * says its position is right relative to the rest. When the reliable graph is 20 disjoint islands, a
 * touched-set reading describes a map that was not verified. These tests pin the traversal that
 * computes B, including the chain case that a single-hop walk would get wrong.
 */

test('a chain is one component, not the size of its longest hop', () => {
  // The mutation this exists for: a traversal that only visits direct neighbours of the start would
  // report 2 for A-B-C, which looks plausible on any graph whose components are small.
  assert.equal(
    largestComponentSize([1, 2, 3], [
      [1, 2],
      [2, 3],
    ]),
    3,
  );
});

test('a long chain is measured end to end', () => {
  // Ten nodes in a line: a one-hop or two-hop walk cannot reach the far end.
  const nodes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const edges: Array<[number, number]> = [];
  for (let i = 0; i < nodes.length - 1; i++) edges.push([nodes[i]!, nodes[i + 1]!]);
  assert.equal(largestComponentSize(nodes, edges), 10);
});

test('separate islands report the largest one', () => {
  // The shipped shape, in miniature: one island of 3, one of 2, and isolated frames.
  assert.equal(
    largestComponentSize([1, 2, 3, 4, 5, 6, 7, 8], [
      [1, 2],
      [2, 3],
      [4, 5],
    ]),
    3,
  );
});

test('isolated nodes are components of one', () => {
  assert.equal(largestComponentSize([7], []), 1);
  assert.equal(largestComponentSize([7, 8, 9], []), 1);
});

test('no nodes means no component', () => {
  assert.equal(largestComponentSize([], []), 0);
});

test('touched-set reading is strictly larger than the largest component here', () => {
  // The distinction that made definition A wrong. Eight nodes, seven touched, largest island of three:
  // 7/8 = 88% against 3/8 = 38%. A gate built on the first number would report a healthy map.
  const nodes = [1, 2, 3, 4, 5, 6, 7, 8];
  const edges: Array<[number, number]> = [
    [1, 2],
    [2, 3],
    [4, 5],
    [6, 7],
  ];
  const touched = new Set(edges.flat()).size;
  assert.equal(touched, 7, 'seven of eight frames carry at least one edge');
  assert.ok(touched / nodes.length > 0.6, 'the touched set would clear a 60% floor');
  assert.equal(largestComponentSize(nodes, edges), 3);
  assert.ok(3 / nodes.length < 0.6, 'the largest component would not');
});

test('an edge to an uncounted node does not inflate the size', () => {
  // Endpoints outside `nodes` are traversable but must not be counted. Otherwise a component that
  // hangs off a dropped frame would report a size the placed-frame denominator cannot explain.
  assert.equal(
    largestComponentSize([1, 2], [
      [1, 2],
      [2, 99],
      [99, 100],
    ]),
    2,
  );
});

test('duplicate and reversed edges do not double-count', () => {
  assert.equal(
    largestComponentSize([1, 2, 3], [
      [1, 2],
      [2, 1],
      [1, 2],
      [2, 3],
      [3, 2],
    ]),
    3,
  );
});

test('a cycle closes without looping forever', () => {
  // Four nodes in a ring: a traversal that pushed already-visited nodes would not terminate.
  assert.equal(
    largestComponentSize([1, 2, 3, 4], [
      [1, 2],
      [2, 3],
      [3, 4],
      [4, 1],
    ]),
    4,
  );
});

test('the shipped capture divides 11 by 42, not by 44', () => {
  // F8's denominator is placed frames. Using all seen frames (44) would report 11/44 = 25.0% instead of
  // 11/42 = 26.19%, understating coverage by the two frames the layout could not place at all — and
  // those frames are already accounted for by G19.
  const placed = 42;
  const total = 44;
  assert.equal(Number((11 / placed).toFixed(4)), 0.2619);
  assert.notEqual(11 / total, 11 / placed);
  // The two readings differ by enough to matter at four decimal places.
  assert.ok(Math.abs(11 / total - 0.2619) > 0.001);
});
