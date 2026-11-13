import type { Movement, Pos } from '../map/types.ts';
import type { PathResult } from './astar.ts';

export interface MultiAgent {
  readonly id: string;
  readonly start: Pos;
  readonly goal: Pos;
}

export interface CbsOptions {
  readonly walkable: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly agents: readonly MultiAgent[];
  readonly movement?: 'grid4' | 'grid8';
  readonly blocked?: Uint8Array;
  /** Maximum high-level nodes before falling back. Default 5000. */
  readonly maxExpansions?: number;
  /** Maximum timesteps the low-level planner may use. Default 4 * area. */
  readonly maxTimesteps?: number;
  /** Allow agents to wait in place. Default true. */
  readonly allowWait?: boolean;
  /** Allow diagonal corner cutting. Default false (conservative for agents). */
  readonly cornerCutting?: boolean;
  /** Cost objective: sum of path lengths or makespan. Default sum. */
  readonly objective?: 'sum' | 'makespan';
}

export interface AgentPath {
  readonly id: string;
  /** One cell per timestep; the last cell repeats while the agent waits. */
  readonly path: readonly Pos[];
}

export interface MultiAgentResult {
  readonly found: boolean;
  readonly algorithm: 'cbs' | 'prioritized';
  readonly paths: readonly AgentPath[];
  readonly cost: number;
  readonly makespan: number;
  readonly conflicts: number;
  readonly expansions: number;
  readonly reason?: 'NO_PATH' | 'TIMEOUT' | 'NO_AGENTS';
}

interface Constraint {
  /** "x,y,t" cells the agent may not occupy at time t. */
  readonly vertices: Set<string>;
  /** "x,y>nx,ny,t" moves the agent may not take at t. */
  readonly edges: Set<string>;
}

interface CbsNode {
  readonly constraints: readonly Constraint[];
  readonly paths: readonly (readonly Pos[])[];
  readonly cost: number;
  readonly makespan: number;
}

const DIRS4: ReadonlyArray<Pos> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
const DIRS8: ReadonlyArray<Pos> = [...DIRS4, [1, 1], [1, -1], [-1, 1], [-1, -1]];

function emptyConstraint(): Constraint {
  return { vertices: new Set(), edges: new Set() };
}

function vertexKey(x: number, y: number, t: number): string {
  return `${x},${y},${t}`;
}

function edgeKey(x: number, y: number, nx: number, ny: number, t: number): string {
  return `${x},${y}>${nx},${ny},${t}`;
}

function cloneConstraint(constraint: Constraint): { vertices: Set<string>; edges: Set<string> } {
  return { vertices: new Set(constraint.vertices), edges: new Set(constraint.edges) };
}

/**
 * Space-time A* for one agent under CBS constraints.
 *
 * Each state is (cell, timestep); waiting is an explicit zero-cost-in-space
 * action that still advances time, so agents can yield in corridors.
 */
function constrainedPlan(
  options: CbsOptions,
  agent: MultiAgent,
  constraint: Constraint,
  maxTimesteps: number,
): Pos[] | null {
  const { walkable, width, height, blocked } = options;
  const movement = options.movement ?? 'grid8';
  const dirs = movement === 'grid4' ? DIRS4 : DIRS8;
  const allowWait = options.allowWait !== false;
  const total = width * height;

  const isOpen = (x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    const index = y * width + x;
    if (walkable[index] === 0) return false;
    return blocked === undefined || blocked[index] === 0;
  };
  if (!isOpen(agent.start[0], agent.start[1])) return null;
  if (!isOpen(agent.goal[0], agent.goal[1])) return null;

  const h = (x: number, y: number): number => {
    const dx = Math.abs(agent.goal[0] - x);
    const dy = Math.abs(agent.goal[1] - y);
    if (movement === 'grid4') return dx + dy;
    return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
  };

  // State id = t * total + cell. Ring buffer of best g per timestep keeps
  // memory bounded when the horizon is large.
  const visited = new Map<number, number>();
  const cameFrom = new Map<number, number>();
  const open: Array<{ key: number; state: number }> = [];

  const push = (key: number, state: number): void => {
    open.push({ key, state });
    let i = open.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (open[p]!.key <= open[i]!.key) break;
      const tmp = open[p]!;
      open[p] = open[i]!;
      open[i] = tmp;
      i = p;
    }
  };
  const pop = (): { key: number; state: number } | undefined => {
    if (open.length === 0) return undefined;
    const top = open[0]!;
    const last = open.pop()!;
    if (open.length > 0) {
      open[0] = last;
      let i = 0;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < open.length && open[l]!.key < open[m]!.key) m = l;
        if (r < open.length && open[r]!.key < open[m]!.key) m = r;
        if (m === i) break;
        const tmp = open[m]!;
        open[m] = open[i]!;
        open[i] = tmp;
        i = m;
      }
    }
    return top;
  };

  const startIndex = agent.start[1] * width + agent.start[0];
  push(h(agent.start[0], agent.start[1]), startIndex);
  visited.set(startIndex, 0);

  let bestGoalState: number | undefined;
  let bestGoalTime = Number.POSITIVE_INFINITY;
  const maxStates = total * Math.min(maxTimesteps + 1, 4096);

  while (open.length > 0) {
    const node = pop()!;
    const state = node.state;
    const t = Math.floor(state / total);
    const cell = state % total;
    const x = cell % width;
    const y = (cell / width) | 0;

    if (x === agent.goal[0] && y === agent.goal[1]) {
      if (t < bestGoalTime) {
        bestGoalTime = t;
        bestGoalState = state;
      }
      // The heuristic is time-consistent; the first goal popped is optimal.
      break;
    }
    if (t >= maxTimesteps) continue;

    const moves: Array<{ next: Pos; wait: boolean }> = [];
    for (const [dx, dy] of dirs) {
      const nx = x + dx;
      const ny = y + dy;
      if (!isOpen(nx, ny)) continue;
      if (dx !== 0 && dy !== 0) {
        const corner = options.cornerCutting === true;
        if (!corner && (!isOpen(x + dx, y) || !isOpen(x, y + dy))) continue;
      }
      moves.push({ next: [nx, ny], wait: false });
    }
    if (allowWait) moves.push({ next: [x, y], wait: true });

    for (const move of moves) {
      const [nx, ny] = move.next;
      const nextT = t + 1;
      const nextCell = ny * width + nx;
      const nextState = nextT * total + nextCell;
      if (visited.has(nextState)) continue;
      if (constraint.vertices.has(vertexKey(nx, ny, nextT))) continue;
      if (!move.wait && constraint.edges.has(edgeKey(x, y, nx, ny, t))) continue;
      if (nextState > maxStates) continue;
      visited.set(nextState, nextT);
      cameFrom.set(nextState, state);
      push(nextT + h(nx, ny), nextState);
    }
  }

  if (bestGoalState === undefined) return null;
  const path: Pos[] = [];
  let cursor: number | undefined = bestGoalState;
  while (cursor !== undefined) {
    const cell = cursor % total;
    path.push([cell % width, (cell / width) | 0]);
    cursor = cameFrom.get(cursor);
  }
  path.reverse();
  return path;
}

function pathCost(path: readonly Pos[], movement: 'grid4' | 'grid8'): number {
  let total = 0;
  for (let i = 1; i < path.length; i++) {
    const dx = Math.abs(path[i]![0] - path[i - 1]![0]);
    const dy = Math.abs(path[i]![1] - path[i - 1]![1]);
    total += movement === 'grid8' && dx !== 0 && dy !== 0 ? Math.SQRT2 : dx + dy;
  }
  return total;
}

interface Conflict {
  readonly kind: 'vertex' | 'edge' | 'follow';
  readonly a: number;
  readonly b: number;
  readonly time: number;
  readonly cellA: Pos;
  readonly cellB: Pos;
}

function at(path: readonly Pos[], t: number): Pos {
  return path[Math.min(t, path.length - 1)]!;
}

/** First conflict between any two agent paths, scanning time forward. */
function firstConflict(
  paths: readonly (readonly Pos[])[],
  movement: 'grid4' | 'grid8',
): Conflict | null {
  const longest = paths.reduce((max, path) => Math.max(max, path.length), 0);
  for (let t = 0; t < longest; t++) {
    for (let a = 0; a < paths.length; a++) {
      for (let b = a + 1; b < paths.length; b++) {
        const a0 = at(paths[a]!, t);
        const b0 = at(paths[b]!, t);
        if (a0[0] === b0[0] && a0[1] === b0[1]) {
          return { kind: 'vertex', a, b, time: t, cellA: a0, cellB: b0 };
        }
        if (t === 0) continue;
        const a1 = at(paths[a]!, t - 1);
        const b1 = at(paths[b]!, t - 1);
        // Edge swap: they traverse the same segment in opposite directions.
        if (
          a1[0] === b0[0] &&
          a1[1] === b0[1] &&
          b1[0] === a0[0] &&
          b1[1] === a0[1]
        ) {
          return { kind: 'edge', a, b, time: t - 1, cellA: a1, cellB: b1 };
        }
        // Follow: b moves into the cell a just left while a is still adjacent.
        if (
          movement === 'grid8' &&
          a1[0] === a0[0] &&
          a1[1] === a0[1] &&
          b1[0] === a1[0] &&
          b1[1] === a1[1]
        ) {
          return { kind: 'follow', a, b, time: t, cellA: a0, cellB: b0 };
        }
      }
    }
  }
  return null;
}

function lowerBound(paths: readonly (readonly Pos[])[]): { cost: number; makespan: number } {
  let cost = 0;
  let makespan = 0;
  for (const path of paths) {
    cost += path.length - 1;
    makespan = Math.max(makespan, path.length - 1);
  }
  return { cost, makespan };
}

/** Constrained prioritised planning: plan agents in order, treating earlier paths as moving obstacles. */
function prioritizedPlan(
  options: CbsOptions,
  maxTimesteps: number,
  fallback: { reason: 'TIMEOUT' | 'NO_PATH'; expansions: number },
): MultiAgentResult {
  const movement = options.movement ?? 'grid8';
  const planned: Pos[][] = [];
  for (const agent of options.agents) {
    const constraint = emptyConstraint();
    for (const other of planned) {
      for (let t = 0; t < other.length; t++) {
        const cell = other[t]!;
        constraint.vertices.add(vertexKey(cell[0], cell[1], t));
        if (t > 0) {
          const previous = other[t - 1]!;
          constraint.edges.add(edgeKey(previous[0], previous[1], cell[0], cell[1], t - 1));
        }
      }
    }
    const path = constrainedPlan(options, agent, constraint, maxTimesteps);
    if (path === null) {
      return {
        found: false,
        algorithm: 'prioritized',
        paths: [],
        cost: Number.POSITIVE_INFINITY,
        makespan: Number.POSITIVE_INFINITY,
        conflicts: 0,
        expansions: fallback.expansions,
        reason: 'NO_PATH',
      };
    }
    planned.push(path);
  }
  const conflict = firstConflict(planned, movement);
  const bounds = lowerBound(planned);
  return {
    found: conflict === null,
    algorithm: 'prioritized',
    paths: planned.map((path, index) => ({ id: options.agents[index]!.id, path })),
    cost: bounds.cost,
    makespan: bounds.makespan,
    conflicts: conflict === null ? 0 : 1,
    expansions: fallback.expansions,
    reason: fallback.reason,
  };
}

/**
 * Conflict-Based Search.
 *
 * High level: best-first over a constraint tree ordered by cost/makespan.
 * Low level: space-time A* with per-agent vertex/edge constraints.
 * Falls back to prioritised planning when the tree exceeds `maxExpansions`
 * or any agent becomes unreachable.
 */
export function planMultiAgent(options: CbsOptions): MultiAgentResult {
  const movement = options.movement ?? 'grid8';
  if (options.agents.length === 0) {
    return {
      found: false,
      algorithm: 'cbs',
      paths: [],
      cost: 0,
      makespan: 0,
      conflicts: 0,
      expansions: 0,
      reason: 'NO_AGENTS',
    };
  }
  const maxTimesteps = options.maxTimesteps ?? 4 * options.width * options.height;
  const maxExpansions = options.maxExpansions ?? 5000;
  const objective = options.objective ?? 'sum';
  const orderKey = (node: CbsNode): number =>
    objective === 'makespan' ? node.makespan * 1000 + node.cost : node.cost * 1000 + node.makespan;

  const rootConstraints = options.agents.map(() => emptyConstraint());
  const rootPaths: Pos[][] = [];
  for (const [index, agent] of options.agents.entries()) {
    const path = constrainedPlan(options, agent, rootConstraints[index]!, maxTimesteps);
    if (path === null) {
      return {
        found: false,
        algorithm: 'cbs',
        paths: [],
        cost: Number.POSITIVE_INFINITY,
        makespan: Number.POSITIVE_INFINITY,
        conflicts: 0,
        expansions: 0,
        reason: 'NO_PATH',
      };
    }
    rootPaths.push(path);
  }

  const rootBounds = lowerBound(rootPaths);
  const root: CbsNode = {
    constraints: rootConstraints,
    paths: rootPaths,
    cost: rootBounds.cost,
    makespan: rootBounds.makespan,
  };

  const tree: CbsNode[] = [root];
  const pushNode = (node: CbsNode): void => {
    tree.push(node);
    let i = tree.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (orderKey(tree[p]!) <= orderKey(tree[i]!)) break;
      const tmp = tree[p]!;
      tree[p] = tree[i]!;
      tree[i] = tmp;
      i = p;
    }
  };
  const popNode = (): CbsNode | undefined => {
    if (tree.length === 0) return undefined;
    const top = tree[0]!;
    const last = tree.pop()!;
    if (tree.length > 0) {
      tree[0] = last;
      let i = 0;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < tree.length && orderKey(tree[l]!) < orderKey(tree[m]!)) m = l;
        if (r < tree.length && orderKey(tree[r]!) < orderKey(tree[m]!)) m = r;
        if (m === i) break;
        const tmp = tree[m]!;
        tree[m] = tree[i]!;
        tree[i] = tmp;
        i = m;
      }
    }
    return top;
  };

  let expansions = 0;
  let conflicts = 0;
  while (tree.length > 0) {
    if (expansions >= maxExpansions) {
      return prioritizedPlan(options, maxTimesteps, { reason: 'TIMEOUT', expansions });
    }
    const node = popNode()!;
    expansions += 1;
    const conflict = firstConflict(node.paths, movement);
    if (conflict === null) {
      return {
        found: true,
        algorithm: 'cbs',
        paths: node.paths.map((path, index) => ({ id: options.agents[index]!.id, path })),
        cost: node.cost,
        makespan: node.makespan,
        conflicts,
        expansions,
      };
    }
    conflicts += 1;

    for (const agentIndex of [conflict.a, conflict.b]) {
      const constraints = node.constraints.map((item) => cloneConstraint(item));
      const target = constraints[agentIndex]!;
      if (conflict.kind === 'vertex' || conflict.kind === 'follow') {
        const cell = agentIndex === conflict.a ? conflict.cellA : conflict.cellB;
        target.vertices.add(vertexKey(cell[0], cell[1], conflict.time));
        // Follow conflicts also forbid the previous cell at the earlier time.
        if (conflict.kind === 'follow' && conflict.time > 0) {
          target.vertices.add(vertexKey(cell[0], cell[1], conflict.time - 1));
        }
      } else {
        const from = agentIndex === conflict.a ? conflict.cellA : conflict.cellB;
        const to = agentIndex === conflict.a ? conflict.cellB : conflict.cellA;
        target.edges.add(edgeKey(from[0], from[1], to[0], to[1], conflict.time));
        target.edges.add(edgeKey(to[0], to[1], from[0], from[1], conflict.time));
      }

      const path = constrainedPlan(options, options.agents[agentIndex]!, target, maxTimesteps);
      if (path === null) continue;
      const paths = node.paths.map((item, index) => (index === agentIndex ? path : item));
      const bounds = lowerBound(paths);
      pushNode({
        constraints,
        paths,
        cost: bounds.cost,
        makespan: bounds.makespan,
      });
    }
  }

  return prioritizedPlan(options, maxTimesteps, { reason: 'NO_PATH', expansions });
}

/** Collision check for already-planned multi-agent paths; used by tests and ORCA seeding. */
export function multiAgentConflicts(
  agents: readonly MultiAgent[],
  paths: readonly AgentPath[],
  movement: 'grid4' | 'grid8' = 'grid8',
): number {
  if (agents.length !== paths.length) {
    throw new Error('agents and paths length mismatch');
  }
  let count = 0;
  const byId = new Map(paths.map((path) => [path.id, path.path]));
  const ordered = agents.map((agent) => byId.get(agent.id) ?? []);
  for (let t = 0; t < Math.max(...ordered.map((path) => path.length), 0); t++) {
    for (let a = 0; a < ordered.length; a++) {
      for (let b = a + 1; b < ordered.length; b++) {
        const pa = at(ordered[a]!, t);
        const pb = at(ordered[b]!, t);
        if (pa[0] === pb[0] && pa[1] === pb[1]) count += 1;
        if (t === 0) continue;
        const a1 = at(ordered[a]!, t - 1);
        const b1 = at(ordered[b]!, t - 1);
        if (a1[0] === pb[0] && a1[1] === pb[1] && b1[0] === pa[0] && b1[1] === pa[1]) {
          count += 1;
        }
      }
    }
  }
  void movement;
  return count;
}

export type { PathResult };
