/**
 * CPU and memory of this computer, in the sidebar's footer (RTM F-27g). It says "This computer"
 * because everything above it in the sidebar is about servers.
 *
 * Asks main every few seconds while the window is visible, and not at all while it is hidden.
 * Plain text with a thin bar: nothing flashes, changes colour or is announced by itself.
 */
import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import type { SystemUsage } from '../../shared/ipc';
import { getSystemUsage } from '../api/bridge';
import './SystemMeter.css';

export const METER_REFRESH_MS = 3_000;

function gigabytes(kilobytes: number): string {
  return (kilobytes / 1024 / 1024).toFixed(1);
}

function Gauge({ label, percent, title }: { label: string; percent: number | null; title: string }): JSX.Element {
  const known = percent === null ? {} : { role: 'meter', 'aria-valuenow': percent, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuetext': title, 'aria-label': label };
  return (
    <span className="bt-meter__gauge" title={title} {...known}>
      {label} <span className="bt-meter__value">{percent === null ? '–' : `${String(percent)}%`}</span>
      <span aria-hidden="true" className="bt-meter__bar">
        <span className="bt-meter__fill" style={{ width: `${String(percent ?? 0)}%` }} />
      </span>
    </span>
  );
}

export function SystemMeter(): JSX.Element | null {
  const [usage, setUsage] = useState<SystemUsage | null>(null);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setInterval> | null = null;
    const ask = (): void => {
      void getSystemUsage().then((answer) => {
        if (live) setUsage(answer);
      });
    };
    const follow = (): void => {
      if (timer !== null) clearInterval(timer);
      timer = null;
      if (document.visibilityState !== 'hidden') {
        ask();
        timer = setInterval(ask, METER_REFRESH_MS);
      }
    };
    follow();
    document.addEventListener('visibilitychange', follow);
    return () => {
      live = false;
      if (timer !== null) clearInterval(timer);
      document.removeEventListener('visibilitychange', follow);
    };
  }, []);

  if (usage === null || usage.memoryTotalKb <= 0) {
    return null;
  }
  const memory = Math.round((usage.memoryUsedKb / usage.memoryTotalKb) * 100);
  return (
    <div className="bt-meter" role="group" aria-label="This computer">
      <span aria-hidden="true">This computer</span>
      <Gauge
        label="CPU"
        percent={usage.cpuPercent}
        title={usage.cpuPercent === null ? 'Measuring' : `${String(usage.cpuPercent)}% of this computer's processor in use`}
      />
      <Gauge
        label="Memory"
        percent={memory}
        title={`${gigabytes(usage.memoryUsedKb)} of ${gigabytes(usage.memoryTotalKb)} GB of this computer's memory in use`}
      />
    </div>
  );
}
