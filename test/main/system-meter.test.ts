/**
 * The CPU and memory meter (RTM F-27g): what the numbers mean, and that nothing is measured
 * unless somebody asks.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { loadSystemMeter, saveSystemMeter } from '../../src/main/appearance';
import { cpuPercent, memoryUsedKb, MIN_SAMPLE_MS, STALE_SAMPLE_MS, SystemMeter, type CpuTimes } from '../../src/main/system-meter';

const cpu = (busy: number, idle: number): CpuTimes => ({ user: busy, nice: 0, sys: 0, idle, irq: 0 });

describe('CPU use', () => {
  it('is the share of time not idle between two readings, over all processors', () => {
    expect(cpuPercent([cpu(100, 900), cpu(0, 1000)], [cpu(200, 900), cpu(0, 1100)])).toBe(50);
    expect(cpuPercent([cpu(0, 0)], [{ user: 10, nice: 10, sys: 10, irq: 10, idle: 60 }])).toBe(40);
  });

  it('is not guessed when the counters went back, stood still, or a processor came or went', () => {
    expect(cpuPercent([cpu(100, 100)], [cpu(100, 100)])).toBeNull();
    expect(cpuPercent([cpu(100, 100)], [cpu(50, 300)])).toBeNull();
    expect(cpuPercent([cpu(100, 100)], [cpu(150, 150), cpu(1, 1)])).toBeNull();
  });
});

describe('memory use', () => {
  it('leaves out the file cache, so a healthy computer does not read as full', () => {
    // Linux: free is only what nothing has touched yet.
    expect(memoryUsedKb({ total: 1000, free: 50, available: 700 })).toBe(300);
    // macOS: no `available`; the cache is what is file-backed or purgeable.
    expect(memoryUsedKb({ total: 1000, free: 50, fileBacked: 300, purgeable: 50 })).toBe(600);
    // Windows: free already counts the cache.
    expect(memoryUsedKb({ total: 1000, free: 400 })).toBe(600);
  });

  it('stays between nothing and everything', () => {
    expect(memoryUsedKb({ total: 1000, free: 900, fileBacked: 300 })).toBe(0);
    expect(memoryUsedKb({ total: 1000, free: -5 })).toBe(1000);
  });
});

describe('the meter', () => {
  function meter(): { read: SystemMeter['read']; clock: { now: number }; reads: () => number } {
    const clock = { now: 1_000_000 };
    let reads = 0;
    const system = new SystemMeter({
      now: () => clock.now,
      cpus: () => {
        reads += 1;
        return [cpu(reads * 25, reads * 75)];
      },
      memory: () => ({ total: 1000, free: 400 }),
    });
    return { read: () => system.read(), clock, reads: () => reads };
  }

  it('has no CPU figure the first time, and one from then on', () => {
    const it1 = meter();
    expect(it1.read()).toEqual({ cpuPercent: null, memoryUsedKb: 600, memoryTotalKb: 1000 });
    it1.clock.now += 3_000;
    expect(it1.read().cpuPercent).toBe(25);
  });

  it('reads nothing until asked, and not again when asked twice at once', () => {
    const it1 = meter();
    expect(it1.reads()).toBe(0);
    it1.read();
    it1.clock.now += MIN_SAMPLE_MS - 1;
    it1.read();
    expect(it1.reads()).toBe(1);
  });

  it('does not show the average of the time the window was hidden as the CPU now', () => {
    const it1 = meter();
    it1.read();
    it1.clock.now += STALE_SAMPLE_MS + 1;
    expect(it1.read().cpuPercent).toBeNull();
  });

  it('understands what this system really reports for its processors', () => {
    const before = cpus().map((each) => each.times);
    const until = Date.now() + 300;
    while (Date.now() < until);
    const percent = cpuPercent(before, cpus().map((each) => each.times));
    expect(percent).toBeGreaterThan(0);
    expect(percent).toBeLessThanOrEqual(100);
  });
});

describe('the switch', () => {
  it('is on until switched off, and is remembered', () => {
    const directory = mkdtempSync(join(tmpdir(), 'belayterm-meter-'));
    try {
      expect(loadSystemMeter(directory)).toBe(true);
      saveSystemMeter(directory, false);
      expect(loadSystemMeter(directory)).toBe(false);
      saveSystemMeter(directory, true);
      expect(loadSystemMeter(directory)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
