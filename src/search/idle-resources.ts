/**
 * Idle-resource helpers for the background indexer.
 *
 * The indexer is a background task on the same machine the user is working on.
 * It must therefore use what the machine has left over, not what it can take:
 * a background task that competes with the foreground work makes both slower,
 * and on a memory-tight machine it pushes the foreground into swap.
 *
 * The machine load average decides whether a background batch may run, so the
 * batch waits while the machine is busy. The low priority belongs to the
 * embedding child process (./embedding-child.ts): an unprivileged process can
 * lower its own priority but not raise it again.
 */

import { cpus, loadavg } from 'node:os'

/**
 * The default load average above which the machine counts as busy.
 *
 * A quarter of the cores is the threshold: below it the machine has spare
 * capacity, above it the background task would compete with the foreground
 * work the user is waiting on.
 */
function defaultMaxLoad(): number {
  const cores = cpus().length || 1
  return Math.max(1, Math.ceil(cores / 4))
}

/**
 * Whether the machine currently has idle capacity for a background batch.
 *
 * @param maxLoad - Load average above which the machine counts as busy.
 *   Defaults to a quarter of the cores, or `YOMI_EMBED_MAX_LOAD` when set.
 * @returns True when the machine is idle enough for background work.
 */
export function isMachineIdle(maxLoad?: number): boolean {
  const configured = Number(process.env.YOMI_EMBED_MAX_LOAD)
  const threshold =
    typeof maxLoad === 'number' && !Number.isNaN(maxLoad)
      ? maxLoad
      : Number.isFinite(configured) && configured > 0
        ? configured
        : defaultMaxLoad()
  const load = loadavg()[0] ?? 0
  return load < threshold
}

/**
 * The load average the machine currently reports.
 *
 * @returns The one-minute load average.
 */
export function currentLoad(): number {
  return loadavg()[0] ?? 0
}
