const queues = new Map<string, Promise<void>>();

/**
 * Serialize appends that share one destination.
 *
 * Two writers that each open the same JSONL file and append one line can
 * interleave their bytes. The records are small enough that this is unlikely,
 * but "unlikely" is not a guarantee, and a torn line makes the whole file
 * unreadable to the next `JSON.parse` loop. Chaining per key keeps the order
 * deterministic without holding a process-wide lock.
 *
 * This is a within-process guarantee. The map store is single-writer by design,
 * so a second process (the CLI) must not write the same root concurrently; that
 * rule is unchanged.
 *
 * @param key - destination identity, e.g. a directory or a file path.
 * @param run - the write to perform.
 * @returns the task's own result or error; later tasks continue either way.
 */
export function enqueueAppend<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const task = previous.then(run, run);
  const tail = task.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, tail);
  return task.finally(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
}
