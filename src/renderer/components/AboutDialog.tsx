/**
 * Help → About belayterm (DESIGN §4.4).
 *
 * Everything shown here comes from `app:getInfo`, the first channel in `src/shared/ipc.ts`.
 * The renderer has no `process` and no `fs`, so there is no second source for a version
 * string — and if the bridge is missing this dialog says *that*, rather than rendering
 * blanks or crashing. Running `vite dev` in a plain browser is a normal thing to do.
 */

import { useEffect, useRef, useState, type JSX } from 'react';
import type { UpdateCheckResult, UpdateLink, UpdateState } from '../../shared/ipc';
import type { AppInfoState } from '../api/useAppInfo';
import { Dialog } from './Dialog';
import './AboutDialog.css';

interface AboutDialogProps {
  state: AppInfoState;
  onClose: () => void;
  /** What main's update check knows; null until it has answered. */
  updates?: UpdateState | null;
  /** One check now (`settings:checkUpdates`). */
  onCheckUpdates?: () => Promise<UpdateCheckResult>;
  /** Opens the newer release's installer or notes, by a word (`settings:openUpdate`). */
  onOpenUpdate?: (which: UpdateLink) => void;
}

type Check = { status: 'idle' } | { status: 'checking' } | ({ status: 'done' } & UpdateCheckResult);

/**
 * "Is there a newer belayterm?" answered where people look for the version (owner,
 * 2026-12-23): a download button when there is, "you have the latest" when there is not.
 * It asks GitHub by itself only while the automatic check is on (Settings); with it off, it waits
 * for "Check now", so switching the check off still means belayterm asks nobody unprompted.
 */
function UpdateLine({
  version,
  updates,
  onCheckUpdates,
  onOpenUpdate,
}: {
  version: string | null;
  updates: UpdateState | null;
  onCheckUpdates: () => Promise<UpdateCheckResult>;
  onOpenUpdate: (which: UpdateLink) => void;
}): JSX.Element {
  const [check, setCheck] = useState<Check>({ status: 'idle' });
  const asked = useRef(false);
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  const run = (): void => {
    asked.current = true;
    setCheck({ status: 'checking' });
    void onCheckUpdates().then((result) => {
      if (alive.current) setCheck({ status: 'done', ...result });
    });
  };

  const known = updates?.available ?? null;
  const enabled = updates?.enabled === true;
  useEffect(() => {
    if (!asked.current && enabled && known === null) run();
    // `run` is recreated each render; asking once is what matters, and `asked` guards that.
  }, [enabled, known]);

  const newer = known ?? (check.status === 'done' && check.outcome === 'newer' ? check.available : null);
  if (newer !== null) {
    return (
      <div className="bt-about__update bt-about__update--newer" data-update="newer">
        <p>
          <strong>belayterm {newer}</strong> is available.{version !== null ? ` You have ${version}.` : ''}
        </p>
        <div className="bt-about__update-actions">
          <button type="button" className="bt-button bt-button--primary" onClick={() => onOpenUpdate('download')}>
            Download {newer}
          </button>
          <button type="button" className="bt-button" onClick={() => onOpenUpdate('notes')}>
            What&apos;s new
          </button>
        </div>
      </div>
    );
  }
  if (check.status === 'checking') {
    return (
      <div className="bt-about__update" data-update="checking">
        <p>Checking for a newer version…</p>
      </div>
    );
  }
  if (check.status === 'done') {
    const latest = check.outcome === 'current';
    return (
      <div className="bt-about__update" data-update={check.outcome}>
        <p>
          {latest
            ? `✓ You have the latest version${version !== null ? ` (${version})` : ''}.`
            : check.outcome === 'unpublished'
              ? 'GitHub has no public release of belayterm to compare with yet.'
              : 'Could not reach GitHub to check. Try again later.'}
        </p>
        <div className="bt-about__update-actions">
          <button type="button" className="bt-button" onClick={run}>
            {latest ? 'Check again' : 'Try again'}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="bt-about__update" data-update="idle">
      <p>{updates?.enabled === false ? 'Automatic update checks are off (Settings).' : 'Updates'}</p>
      <div className="bt-about__update-actions">
        <button type="button" className="bt-button" onClick={run}>
          Check now
        </button>
      </div>
    </div>
  );
}

function Details({ state }: { state: AppInfoState }): JSX.Element {
  switch (state.status) {
    case 'loading':
      return <p className="bt-about__note">Reading build information…</p>;
    case 'unavailable':
      return (
        <p className="bt-about__note">
          Build information comes from the main process over <code>app:getInfo</code>. This
          window has no preload bridge — so it is running outside Electron, and there is
          nothing to report.
        </p>
      );
    case 'error':
      return (
        <p className="bt-about__note">
          Could not read build information: {state.message}
        </p>
      );
    case 'ready': {
      const { info } = state;
      return (
        <dl className="bt-about__grid">
          <dt>Version</dt>
          <dd>{info.version}</dd>
          <dt>Commit</dt>
          <dd>
            <code>{info.commit}</code>
          </dd>
          <dt>Platform</dt>
          <dd>{info.platform}</dd>
          <dt>Electron</dt>
          <dd>{info.electron}</dd>
          <dt>Chrome</dt>
          <dd>{info.chrome}</dd>
          <dt>Node</dt>
          <dd>{info.node}</dd>
        </dl>
      );
    }
  }
}

export function AboutDialog({ state, onClose, updates = null, onCheckUpdates, onOpenUpdate }: AboutDialogProps): JSX.Element {
  const name = state.status === 'ready' ? state.info.name : 'belayterm';
  const version = state.status === 'ready' ? state.info.version : null;
  return (
    <Dialog
      title={`About ${name}`}
      onDismiss={onClose}
      footer={
        <button type="button" className="bt-button bt-button--primary" onClick={onClose} autoFocus>
          Close
        </button>
      }
    >
      <p className="bt-about__tagline">
        A desktop client for your remote tmux sessions. MIT licensed.
      </p>
      {onCheckUpdates !== undefined && onOpenUpdate !== undefined ? (
        <UpdateLine version={version} updates={updates} onCheckUpdates={onCheckUpdates} onOpenUpdate={onOpenUpdate} />
      ) : null}
      <Details state={state} />
      {/* The same promise the add-host dialog makes (DESIGN §4.2), repeated where people
          look for provenance. */}
      <p className="bt-about__note">
        belayterm never stores passwords or private keys. It uses your existing SSH agent and{' '}
        <code>~/.ssh/config</code>. There is no telemetry.
      </p>
    </Dialog>
  );
}
