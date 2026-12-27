import type { Worker } from "node:worker_threads";

export interface WorkerSlot {
  worker: Worker | null;
  busy: boolean;
  dead: boolean;
  idleTimer?: NodeJS.Timeout;
}

export function cancelRetirement(slot: WorkerSlot): void {
  clearTimeout(slot.idleTimer);
  slot.idleTimer = undefined;
}

/** Arm after the actual reply and queue drain, never on caller cancellation. */
export function retireWhenIdle(slot: WorkerSlot): void {
  const worker = slot.worker;
  if (!worker || slot.busy || slot.idleTimer) return;
  // Keep workers warm across the normal 60 s directory poll.
  slot.idleTimer = setTimeout(() => {
    slot.idleTimer = undefined;
    if (slot.busy || slot.worker !== worker) return;
    slot.worker = null;
    slot.dead = true;
    void worker.terminate().catch(() => {});
  }, 120_000);
  slot.idleTimer.unref();
}
