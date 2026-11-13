export interface OrcaVector {
  readonly x: number;
  readonly y: number;
}

export interface OrcaAgent {
  readonly id: string;
  /** Preferred velocity for this step. */
  readonly velocity: OrcaVector;
  /** Current position. */
  readonly position: OrcaVector;
  /** Collision radius. */
  readonly radius: number;
  /** Maximum speed; defaults to |velocity| * 1.5. */
  readonly maxSpeed?: number;
}

export interface OrcaOptions {
  /** Time horizon in seconds. Default 2. */
  readonly timeHorizon?: number;
  /** Collision-avoidance margin. Default 0.1. */
  readonly timeStep?: number;
  /** Safety margin added to both radii. Default 0.05. */
  readonly margin?: number;
  /** Neighbour search radius; defaults to 4 * max radius + timeHorizon * maxSpeed. */
  readonly neighborDistance?: number;
}

export interface OrcaResult {
  readonly velocities: ReadonlyMap<string, OrcaVector>;
  /** Number of pairwise constraints that were active. */
  readonly constraints: number;
  readonly neighbours: number;
}

const EPSILON = 1e-9;

function add(a: OrcaVector, b: OrcaVector): OrcaVector {
  return { x: a.x + b.x, y: a.y + b.y };
}
function sub(a: OrcaVector, b: OrcaVector): OrcaVector {
  return { x: a.x - b.x, y: a.y - b.y };
}
function scale(a: OrcaVector, k: number): OrcaVector {
  return { x: a.x * k, y: a.y * k };
}
function dot(a: OrcaVector, b: OrcaVector): number {
  return a.x * b.x + a.y * b.y;
}
function length(a: OrcaVector): number {
  return Math.hypot(a.x, a.y);
}
function normalize(a: OrcaVector): OrcaVector {
  const len = length(a);
  return len < EPSILON ? { x: 0, y: 0 } : { x: a.x / len, y: a.y / len };
}

interface Line {
  /** Point on the line. */
  readonly point: OrcaVector;
  /** Unit direction along the boundary. */
  readonly direction: OrcaVector;
}

/** Half-plane: `dot(p - point, normal) >= 0` is allowed. */
interface HalfPlane {
  readonly point: OrcaVector;
  readonly normal: OrcaVector;
}

function lineFromPoints(a: OrcaVector, b: OrcaVector): Line | null {
  const direction = normalize(sub(b, a));
  if (length(direction) < EPSILON) return null;
  return { point: a, direction };
}

/**
 * ORCA half-plane for agent `a` against `b`.
 *
 * Each agent takes half the responsibility for avoidance (reciprocity), so the
 * allowed velocity region is the half-plane in front of the combined velocity
 * obstacle. Degenerate cases (touching, zero relative velocity) turn into a
 * separating half-plane instead of an undefined line.
 */
function orcaHalfPlane(
  a: OrcaAgent,
  b: OrcaAgent,
  options: Required<OrcaOptions>,
): HalfPlane | null {
  const relativePosition = sub(b.position, a.position);
  const relativeVelocity = sub(a.velocity, b.velocity);
  const combinedRadius = a.radius + b.radius + options.margin * 2;
  const distanceSquared = dot(relativePosition, relativePosition);

  let line: Line | null = null;
  let u: OrcaVector;

  if (distanceSquared > combinedRadius * combinedRadius) {
    // No overlap: build the velocity obstacle cone.
    const invTimeHorizon = 1 / options.timeHorizon;
    const w = sub(relativeVelocity, scale(relativePosition, invTimeHorizon));
    const wLengthSquared = dot(w, w);
    const dotProduct = dot(w, relativePosition);
    if (dotProduct < 0 && dotProduct * dotProduct > combinedRadius * combinedRadius * wLengthSquared) {
      // Project on the cutoff circle.
      const wLength = Math.sqrt(wLengthSquared);
      const unitW = wLength < EPSILON ? { x: 1, y: 0 } : scale(w, 1 / wLength);
      line = {
        point: add(scale(relativePosition, invTimeHorizon), scale(unitW, combinedRadius * invTimeHorizon)),
        direction: { x: unitW.y, y: -unitW.x },
      };
      u = scale(unitW, combinedRadius * invTimeHorizon - wLength);
    } else {
      // Project on one of the two cone legs.
      const legSquared = distanceSquared - combinedRadius * combinedRadius;
      if (legSquared < 0) return null;
      const leg = Math.sqrt(legSquared);
      const leftLeg = {
        x: (relativePosition.x * leg - relativePosition.y * combinedRadius) / distanceSquared,
        y: (relativePosition.x * combinedRadius + relativePosition.y * leg) / distanceSquared,
      };
      const rightLeg = {
        x: (relativePosition.x * leg + relativePosition.y * combinedRadius) / distanceSquared,
        y: (-relativePosition.x * combinedRadius + relativePosition.y * leg) / distanceSquared,
      };
      const dotLeft = dot(relativeVelocity, leftLeg);
      const dotRight = dot(relativeVelocity, rightLeg);
      if (dotLeft > dotRight) {
        line = lineFromPoints(
          scale(leftLeg, combinedRadius),
          scale(relativePosition, invTimeHorizon),
        );
        u = sub(scale(leftLeg, dotLeft), relativeVelocity);
      } else {
        line = lineFromPoints(
          scale(rightLeg, combinedRadius),
          scale(relativePosition, invTimeHorizon),
        );
        u = sub(scale(rightLeg, dotRight), relativeVelocity);
      }
    }
  } else {
    // Overlapping: push apart at maximum reciprocal speed.
    const invTimeStep = 1 / options.timeStep;
    const w = sub(relativeVelocity, scale(relativePosition, invTimeStep));
    const wLength = length(w);
    const unitW = wLength < EPSILON ? { x: 1, y: 0 } : scale(w, 1 / wLength);
    line = {
      point: add(scale(relativePosition, invTimeStep), scale(unitW, combinedRadius * invTimeStep)),
      direction: { x: unitW.y, y: -unitW.x },
    };
    u = scale(unitW, combinedRadius * invTimeStep - wLength);
  }

  if (line === null) return null;
  // Reciprocity: each agent moves half of u.
  const normal = { x: line.direction.y, y: -line.direction.x };
  const point = add(a.velocity, scale(u, 0.5));
  // Orient the normal so that the preferred velocity is on the allowed side.
  const sign = dot(sub(a.velocity, line.point), normal) >= 0 ? 1 : -1;
  return { point: add(point, { x: 0, y: 0 }), normal: scale(normal, sign) };
}

/**
 * Solve the 2D linear program: maximise `dot(v, preferred)` subject to
 * `dot(v, normal_i) >= dot(point_i, normal_i)` and `|v| <= maxSpeed`.
 *
 * A small deterministic implementation is used instead of a generic LP solver
 * so results are reproducible and dependency-free. It handles the common ORCA
 * case of a few half-planes plus the circular speed constraint.
 */
export function solveLinearProgram(
  preferred: OrcaVector,
  halfPlanes: readonly HalfPlane[],
  maxSpeed: number,
): OrcaVector {
  const preferredLength = length(preferred);
  const clampedPreferred =
    preferredLength > maxSpeed && preferredLength > EPSILON
      ? scale(preferred, maxSpeed / preferredLength)
      : preferred;
  if (halfPlanes.length === 0) return clampedPreferred;

  // Candidate optima: preferred velocity, projection onto each line, and the
  // intersection of each pair of lines. Choose the best feasible candidate.
  const candidates: OrcaVector[] = [clampedPreferred];

  for (const halfPlane of halfPlanes) {
    // Project the preferred velocity onto the constraint boundary.
    const signed = dot(sub(clampedPreferred, halfPlane.point), halfPlane.normal);
    if (signed < 0) {
      candidates.push(sub(clampedPreferred, scale(halfPlane.normal, signed)));
    }
  }

  for (let i = 0; i < halfPlanes.length; i++) {
    for (let j = i + 1; j < halfPlanes.length; j++) {
      const a = halfPlanes[i]!;
      const b = halfPlanes[j]!;
      const denominator = a.normal.x * b.normal.y - a.normal.y * b.normal.x;
      if (Math.abs(denominator) < 1e-9) continue;
      const rhsA = dot(a.point, a.normal);
      const rhsB = dot(b.point, b.normal);
      const x = (rhsA * b.normal.y - rhsB * a.normal.y) / denominator;
      const y = (a.normal.x * rhsB - b.normal.x * rhsA) / denominator;
      candidates.push({ x, y });
    }
  }

  let best = { x: 0, y: 0 };
  let bestScore = Number.NEGATIVE_INFINITY;
  let bestFeasible = false;

  const consider = (candidate: OrcaVector): void => {
    let v = candidate;
    const len = length(v);
    if (len > maxSpeed && len > EPSILON) v = scale(v, maxSpeed / len);
    for (const halfPlane of halfPlanes) {
      if (dot(sub(v, halfPlane.point), halfPlane.normal) < -1e-6) return;
    }
    const score = dot(v, preferred);
    if (!bestFeasible || score > bestScore + EPSILON) {
      bestScore = score;
      best = v;
      bestFeasible = true;
    }
  };

  for (const candidate of candidates) consider(candidate);

  if (!bestFeasible) {
    // No corner of the feasible region is reachable: sample the speed circle
    // so the solver always returns a legal velocity rather than stopping.
    const samples = 128;
    for (let i = 0; i < samples; i++) {
      const angle = (2 * Math.PI * i) / samples;
      consider({ x: Math.cos(angle) * maxSpeed, y: Math.sin(angle) * maxSpeed });
    }
  }

  return best;
}

/**
 * One ORCA step: compute new velocities for every agent simultaneously.
 *
 * Agents beyond `neighborDistance` are ignored, which keeps the cost linear in
 * the number of nearby agents rather than total agents.
 */
export function orcaStep(
  agents: readonly OrcaAgent[],
  options: OrcaOptions = {},
): OrcaResult {
  const resolved: Required<OrcaOptions> = {
    timeHorizon: options.timeHorizon ?? 2,
    timeStep: options.timeStep ?? 0.1,
    margin: options.margin ?? 0.05,
    neighborDistance:
      options.neighborDistance ??
      4 * Math.max(...agents.map((agent) => agent.radius), 0.5) + 8,
  };
  const velocities = new Map<string, OrcaVector>();
  let constraintCount = 0;
  let neighbourCount = 0;

  for (const agent of agents) {
    const maxSpeed = agent.maxSpeed ?? Math.max(0.1, length(agent.velocity) * 1.5);
    const halfPlanes: HalfPlane[] = [];
    for (const other of agents) {
      if (other.id === agent.id) continue;
      const distance = length(sub(other.position, agent.position));
      if (distance > resolved.neighborDistance) continue;
      neighbourCount += 1;
      const halfPlane = orcaHalfPlane(agent, other, resolved);
      if (halfPlane !== null) {
        halfPlanes.push(halfPlane);
        constraintCount += 1;
      }
    }
    const velocity = solveLinearProgram(agent.velocity, halfPlanes, maxSpeed);
    velocities.set(agent.id, velocity);
  }

  return { velocities, constraints: constraintCount, neighbours: neighbourCount };
}

export interface OrcaSimulationAgent extends OrcaAgent {
  readonly goal: OrcaVector;
}

export interface OrcaWorld {
  readonly walkable: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface OrcaStepReport {
  readonly positions: ReadonlyMap<string, OrcaVector>;
  readonly velocities: ReadonlyMap<string, OrcaVector>;
  readonly collisions: number;
  readonly reached: number;
  readonly wallHits: number;
}

/**
 * One simulate-and-avoid tick: seek the goal, run ORCA, then reject any
 * velocity that would enter a wall cell. A rejected velocity becomes zero, so
 * the agent stops at the wall instead of vibrating through it.
 */
export function orcaSimulate(
  agents: readonly OrcaSimulationAgent[],
  walkable: Uint8Array,
  width: number,
  height: number,
  dt = 0.1,
  options: OrcaOptions = {},
): OrcaStepReport {
  const isOpen = (x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    return walkable[y * width + x] !== 0;
  };
  const preferred = new Map<string, OrcaVector>();
  for (const agent of agents) {
    const toGoal = sub(agent.goal, agent.position);
    const maxSpeed = agent.maxSpeed ?? 1;
    const direction = normalize(toGoal);
    preferred.set(agent.id, scale(direction, maxSpeed));
  }
  const step = orcaStep(
    agents.map((agent) => ({ ...agent, velocity: preferred.get(agent.id)! })),
    options,
  );

  const positions = new Map<string, OrcaVector>();
  let collisions = 0;
  let reached = 0;
  let wallHits = 0;
  for (const agent of agents) {
    let velocity = step.velocities.get(agent.id) ?? { x: 0, y: 0 };
    const next = add(agent.position, scale(velocity, dt));
    const cellX = Math.round(next.x);
    const cellY = Math.round(next.y);
    if (!isOpen(cellX, cellY)) {
      wallHits += 1;
      positions.set(agent.id, agent.position);
      continue;
    }
    // Sliding: try axis-aligned components before stopping dead.
    if (velocity.x !== 0 && !isOpen(Math.round(agent.position.x + velocity.x * dt), Math.round(agent.position.y))) {
      velocity = { x: 0, y: velocity.y };
    }
    if (velocity.y !== 0 && !isOpen(Math.round(agent.position.x), Math.round(agent.position.y + velocity.y * dt))) {
      velocity = { x: velocity.x, y: 0 };
    }
    const slid = add(agent.position, scale(velocity, dt));
    const slidOpen =
      isOpen(Math.round(slid.x), Math.round(slid.y)) &&
      // Require the straight segment midpoint too, so a diagonal step cannot
      // clip the corner of a wall cell.
      isOpen(
        Math.round((agent.position.x + slid.x) / 2),
        Math.round((agent.position.y + slid.y) / 2),
      );
    if (!slidOpen) {
      wallHits += 1;
      positions.set(agent.id, agent.position);
      continue;
    }
    positions.set(agent.id, slid);
    if (length(sub(agent.goal, slid)) < 0.5) reached += 1;
  }
  for (let i = 0; i < agents.length; i++) {
    for (let j = i + 1; j < agents.length; j++) {
      const a = agents[i]!;
      const b = agents[j]!;
      const pa = positions.get(a.id)!;
      const pb = positions.get(b.id)!;
      if (length(sub(pa, pb)) < a.radius + b.radius - 1e-6) collisions += 1;
    }
  }
  return {
    positions,
    velocities: step.velocities,
    collisions,
    reached,
    wallHits,
  };
}

export { add, dot, length, normalize, scale, sub };
