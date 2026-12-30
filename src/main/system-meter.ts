/**
 * How busy this computer is: its CPU and memory, for the small meter in the sidebar
 * (RTM F-27g). This computer only, never a host.
 *
 * Nothing runs on a timer here. The page asks while its window is visible, so a hidden window
 * costs nothing. CPU use is a difference between two readings of the processors' own counters,
 * which is why the first answer has none.
 */
import { cpus } from 'node:os';

import type { SystemUsage } from '../shared/ipc.js';

/** Each processor's time so far, in ms, as `os.cpus()` gives it. */
export type CpuTimes = Record<'user' | 'nice' | 'sys' | 'idle' | 'irq', number>;

/** Kilobytes, as Electron's `process.getSystemMemoryInfo()` gives them. */
export interface MemoryInfo {
  total: number;
  free: number;
  available?: number;
  fileBacked?: number;
  purgeable?: number;
}

export interface MeterSources {
  cpus(): readonly CpuTimes[];
  memory(): MemoryInfo;
  now(): number;
}

/** Asked again sooner than this (two windows, a reload), the last answer is given again. */
export const MIN_SAMPLE_MS = 1_000;
/** A reading older than this says how busy the computer was while nobody looked, not now. */
export const STALE_SAMPLE_MS = 15_000;

/**
 * What programs use, leaving out what the system would hand back at once: its file cache.
 * Counting only `free` reads as nearly full on a healthy Mac or Linux machine, because both
 * fill spare memory with cache. Linux says what is available; macOS says how much is cache.
 */
export function memoryUsedKb(info: MemoryInfo): number {
  const spare = info.available ?? info.free + (info.fileBacked ?? 0) + (info.purgeable ?? 0);
  return Math.min(info.total, Math.max(0, info.total - spare));
}

function totals(times: readonly CpuTimes[]): { busy: number; all: number } {
  let busy = 0;
  let idle = 0;
  for (const each of times) {
    busy += each.user + each.nice + each.sys + each.irq;
    idle += each.idle;
  }
  return { busy, all: busy + idle };
}

/** 0 to 100 over all processors, or null where the counters cannot say (reset, or no time passed). */
export function cpuPercent(before: readonly CpuTimes[], after: readonly CpuTimes[]): number | null {
  if (before.length !== after.length) {
    return null;
  }
  const [from, to] = [totals(before), totals(after)];
  const [busy, all] = [to.busy - from.busy, to.all - from.all];
  return all > 0 && busy >= 0 && busy <= all ? Math.round((busy / all) * 100) : null;
}

export class SystemMeter {
  private last: { at: number; times: readonly CpuTimes[]; usage: SystemUsage } | null = null;

  constructor(
    private readonly sources: MeterSources = {
      cpus: () => cpus().map((each) => each.times),
      memory: () => process.getSystemMemoryInfo(),
      now: () => Date.now(),
    },
  ) {}

  read(): SystemUsage {
    const at = this.sources.now();
    const age = this.last === null ? Infinity : at - this.last.at;
    if (this.last !== null && age >= 0 && age < MIN_SAMPLE_MS) {
      return this.last.usage;
    }
    const times = this.sources.cpus();
    const memory = this.sources.memory();
    const usage: SystemUsage = {
      cpuPercent: this.last !== null && age >= 0 && age <= STALE_SAMPLE_MS ? cpuPercent(this.last.times, times) : null,
      memoryUsedKb: memoryUsedKb(memory),
      memoryTotalKb: memory.total,
    };
    this.last = { at, times, usage };
    return usage;
  }
}
