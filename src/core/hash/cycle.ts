export class CyclicDependencyError extends Error {
  readonly code = 'ERR_CYCLIC_DEPENDENCY';
  readonly cycle: string[];

  constructor(cycle: string[]) {
    super(`cyclic effective dependency: ${cycle.join(' -> ')}`);
    this.name = 'CyclicDependencyError';
    this.cycle = cycle;
  }
}

export function detectCycles(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  const nodes = new Set<string>(graph.keys());
  for (const targets of graph.values()) {
    for (const target of targets) nodes.add(target);
  }

  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const stack: string[] = [];
  const seen = new Set<string>();
  const cycles: string[][] = [];

  const visit = (node: string): void => {
    color.set(node, GRAY);
    stack.push(node);

    const targets = [...(graph.get(node) ?? [])].sort();
    for (const target of targets) {
      const state = color.get(target) ?? WHITE;
      if (state === WHITE) {
        visit(target);
      } else if (state === GRAY) {
        const start = stack.indexOf(target);
        const cycle = [...stack.slice(start), target];
        const key = cycle.join('\0');
        if (!seen.has(key)) {
          seen.add(key);
          cycles.push(cycle);
        }
      }
    }

    stack.pop();
    color.set(node, BLACK);
  };

  for (const node of [...nodes].sort()) {
    if ((color.get(node) ?? WHITE) === WHITE) visit(node);
  }
  return cycles;
}

export function assertAcyclic(graph: ReadonlyMap<string, readonly string[]>): void {
  const [first] = detectCycles(graph);
  if (first !== undefined) throw new CyclicDependencyError(first);
}
