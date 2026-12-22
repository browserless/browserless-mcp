import { randomUUID } from 'node:crypto';

export const RUN_IDLE_MS = 30 * 60 * 1000;
export const MAX_TRACKED_RUNS = 10_000;
const runs = new Map<string, { id: string; lastActive: number }>();

function recordActivity(caller: string, id: string, now: number): void {
  runs.delete(caller);
  runs.set(caller, { id, lastActive: now });
  if (runs.size > MAX_TRACKED_RUNS) {
    const oldest = runs.keys().next();
    if (!oldest.done) runs.delete(oldest.value);
  }
}

export const startRunCall = (caller: string, now = Date.now()): string => {
  const run = runs.get(caller);
  const id = run && now - run.lastActive < RUN_IDLE_MS ? run.id : randomUUID();
  recordActivity(caller, id, now);
  return id;
};

export const endRunCall = (
  caller: string,
  id: string,
  now = Date.now(),
): void => {
  const run = runs.get(caller);
  if (!run || run.id === id) recordActivity(caller, id, now);
};

export const resetRunsForTests = (): void => runs.clear();
