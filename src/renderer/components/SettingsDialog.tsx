/**
 * File → Preferences… (⌘,), and the gear in the sidebar.
 *
 * Three things, all read from main and none invented here:
 *  - Appearance: the same choice as View → Appearance. Main owns it (`nativeTheme`), so the
 *    switch shows what main reports and changes it only through `settings:setAppearance`.
 *  - Updates: whether main checks GitHub (every four hours) for a newer release (update-check.ts).
 *  - Connections: every host in `~/.ssh/config`, with how that file says to reach it, whether
 *    it is shown in the sidebar (RTM F-12), and a Test that logs in and out again (F-12a).
 *    The config itself is read-only here; editing hosts is the Add host dialog's job
 *    (DESIGN §4.2), and changing the file belongs to the user's editor.
 */

import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import type { AdoptHostResult, Appearance, HostChoice, UpdateState } from '../../shared/ipc';
import { HOST_STATE_GLYPH, HOST_STATE_LABEL, describeReason } from '../hostStatus';
import { PASTE_CHECKS, type PasteCheck } from '../paste-check';
import type { Host } from '../types';
import { AgentBridgeSettings } from './AgentBridgeSettings';
import { AiSettings } from './AiSettings';
import { NotificationSettings } from './NotificationSettings';
import { Dialog } from './Dialog';
import { advanceTest, startTest, TEST_CONCURRENCY, type HostTest } from './host-tests';
import './SettingsDialog.css';

export type AppearanceState =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'ready'; appearance: Appearance };

interface SettingsDialogProps {
  hosts: readonly Host[];
  appearance: AppearanceState;
  onSetAppearance: (appearance: Appearance) => void;
  /** Null until main has answered, or when this build's preload has no update check. */
  updates: UpdateState | null;
  onSetUpdateCheck: (enabled: boolean) => void;
  /** Which hosts the sidebar shows (RTM F-12). */
  onChooseHosts: (choice: HostChoice) => void;
  /** Test connects and disconnects through the sidebar's own path. */
  onConnectHost: (host: Host) => void;
  onDisconnectHost: (host: Host) => void;
  /** RTM F-12b: only for hosts main says belayterm can edit. */
  onEditHost: (host: Host) => void;
  /**
   * "Make editable" (owner 2026-12-26): main copies the host from ~/.ssh/config into
   * belayterm.conf after its own dialog. Optional so older harnesses need not pass it.
   */
  onAdoptHost?: (host: Host) => Promise<AdoptHostResult | null>;
  /** RTM F-65: switch Start/Stop on or off for one cloud host. Optional for older harnesses. */
  onSetCloudEnabled?: (host: Host, enabled: boolean) => void;
  /** Which pastes wait to be checked first (owner 2026-12-26). Optional for older harnesses. */
  pasteCheck?: PasteCheck;
  onSetPasteCheck?: (check: PasteCheck) => void;
  /** Whether the sidebar shows this computer's CPU and memory (RTM F-27g). Null: not known. */
  systemMeter?: boolean | null;
  onSetSystemMeter?: (on: boolean) => void;
  onClose: () => void;
}

const PASTE_CHECK_LABEL: Record<PasteCheck, string> = {
  always: 'Show every paste first, to check or edit it',
  'multi-line': 'Show only pastes of more than one line',
  never: 'Paste straight away',
};

/**
 * RTM F-65. Only hosts main recognised as an EC2 instance behind `aws ssm start-session`, each
 * off until switched on here. Without the AWS CLI the switch is replaced by what to install.
 */
function CloudServers({
  hosts,
  onSetCloudEnabled,
}: {
  hosts: readonly Host[];
  onSetCloudEnabled: (host: Host, enabled: boolean) => void;
}): JSX.Element {
  return (
    <>
      <p className="bt-settings__note">
        Start and stop these AWS servers from the sidebar, with the AWS CLI already on this
        computer and its own sign-in. belayterm stores no cloud keys, and can only start, stop and
        check them: never create, delete or resize. Stopping a server ends its tmux sessions, so
        belayterm always asks first.
      </p>
      <ul className="bt-settings__cloud">
        {hosts.map((host) => (
          <li key={host.id}>
            {host.cloud?.cliFound === true ? (
              <label className="bt-settings__check">
                <input
                  type="checkbox"
                  className="bt-settings__cloud-switch"
                  checked={host.cloud.enabled}
                  onChange={(event) => onSetCloudEnabled(host, event.currentTarget.checked)}
                  aria-label={`Start and stop ${host.alias} from belayterm`}
                />{' '}
                <strong>{host.alias}</strong>: start and stop from belayterm
              </label>
            ) : (
              <span className="bt-settings__cloud-missing">
                <strong>{host.alias}</strong>: install the AWS CLI (aws.amazon.com/cli) to start and
                stop this server from belayterm.
              </span>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

const APPEARANCE_CHOICES: readonly { value: Appearance; label: string }[] = [
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
  { value: 'system', label: 'Same as system' },
];

/** How the config says to get there, in words. ProxyCommand wins, as it does in `ssh`. */
export function routeText(host: Host): string {
  if (host.usesProxyCommand) {
    return 'Proxy command';
  }
  if (host.jumpHosts.length > 0) {
    return `Via ${host.jumpHosts.join(' → ')}`;
  }
  return 'Direct';
}

function AppearanceSwitch({
  state,
  onChange,
}: {
  state: AppearanceState;
  onChange: (appearance: Appearance) => void;
}): JSX.Element {
  if (state.status === 'unavailable') {
    return <p className="bt-settings__note">Appearance is kept by the main process, and this window has no bridge to it.</p>;
  }
  return (
    <div className="bt-settings__segmented" role="radiogroup" aria-label="Appearance">
      {APPEARANCE_CHOICES.map((choice) => {
        const checked = state.status === 'ready' && state.appearance === choice.value;
        return (
          <button
            key={choice.value}
            type="button"
            role="radio"
            aria-checked={checked}
            className="bt-settings__segment"
            data-value={choice.value}
            disabled={state.status === 'loading'}
            onClick={() => onChange(choice.value)}
          >
            {choice.label}
          </button>
        );
      })}
    </div>
  );
}

/** Tests in progress and their answers, by host id; and the hosts waiting for Test all. */
function useHostTests(
  hosts: readonly Host[],
  connect: (host: Host) => void,
  disconnect: (host: Host) => void,
): { tests: ReadonlyMap<string, HostTest>; test: (host: Host) => void; testAll: () => void; busy: boolean } {
  const [tests, setTests] = useState<ReadonlyMap<string, HostTest>>(new Map());
  const [queue, setQueue] = useState<readonly string[]>([]);
  const [tick, setTick] = useState(0);

  const running = [...tests.values()].filter((test) => test.phase === 'running').length;

  function begin(host: Host): void {
    const test = startTest(host, Date.now());
    setTests((previous) => new Map(previous).set(host.id, test));
    if (test.phase === 'running') {
      connect(host);
    }
  }

  // Every host change, and a slow tick for the give-up time: move each running test on.
  useEffect(() => {
    const now = Date.now();
    let changed = false;
    const next = new Map(tests);
    for (const [id, test] of tests) {
      const host = hosts.find((candidate) => candidate.id === id);
      if (host === undefined || test.phase !== 'running') {
        continue;
      }
      const advanced = advanceTest(test, host, now);
      if (advanced !== test) {
        next.set(id, advanced);
        changed = true;
        // It was not connected before the test, so the test leaves it as it found it.
        if (advanced.phase === 'done' && host.state === 'connected') {
          disconnect(host);
        }
      }
    }
    if (changed) {
      setTests(next);
    }
  }, [hosts, tests, tick, disconnect]);

  useEffect(() => {
    if (running === 0) {
      return;
    }
    const timer = window.setInterval(() => setTick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  // Test all: start the next ones as earlier ones finish, a few at a time.
  useEffect(() => {
    if (queue.length === 0 || running >= TEST_CONCURRENCY) {
      return;
    }
    const [id, ...rest] = queue;
    setQueue(rest);
    const host = hosts.find((candidate) => candidate.id === id);
    if (host !== undefined) {
      begin(host);
    }
    // Runs on the queue and the count only: `begin` and `hosts` are read as they are now.
  }, [queue, running]);

  return {
    tests,
    test: begin,
    testAll: () => setQueue(hosts.map((host) => host.id)),
    busy: running > 0 || queue.length > 0,
  };
}

function ConnectionsTable({
  hosts,
  onChooseHosts,
  onConnectHost,
  onDisconnectHost,
  onEditHost,
  onAdoptHost,
}: {
  hosts: readonly Host[];
  onChooseHosts: (choice: HostChoice) => void;
  onConnectHost: (host: Host) => void;
  onDisconnectHost: (host: Host) => void;
  onEditHost: (host: Host) => void;
  onAdoptHost: ((host: Host) => Promise<AdoptHostResult | null>) | undefined;
}): JSX.Element {
  const { tests, test, testAll, busy } = useHostTests(hosts, onConnectHost, onDisconnectHost);
  /** Per host, why "Make editable" did not happen. Cancelling says nothing: the user chose it. */
  const [adoptNotes, setAdoptNotes] = useState<ReadonlyMap<string, string>>(new Map());
  async function adopt(host: Host): Promise<void> {
    if (onAdoptHost === undefined) {
      return;
    }
    const result = await onAdoptHost(host);
    if (result?.ok === true) {
      // Copied: straight on to what the user clicked Edit for.
      onEditHost(host);
    }
    const note =
      result === null || result.ok || result.problem === 'cancelled'
        ? null
        : result.problem === 'config-unsafe'
          ? 'Not copied: ~/.ssh/config can be changed by other users, so ssh would refuse it.'
          : result.problem === 'write-failed'
            ? 'Not copied: belayterm could not write ~/.ssh/belayterm.conf.'
            : 'Not copied: this entry changed, or uses settings belayterm cannot edit.';
    setAdoptNotes((previous) => {
      const next = new Map(previous);
      if (note === null) {
        next.delete(host.id);
      } else {
        next.set(host.id, note);
      }
      return next;
    });
  }
  if (hosts.length === 0) {
    return <p className="bt-settings__note">No hosts in ~/.ssh/config yet.</p>;
  }
  const shownCount = hosts.filter((host) => host.shown).length;

  function setShown(host: Host, shown: boolean): void {
    const aliases = hosts.filter((other) => (other.id === host.id ? shown : other.shown)).map((other) => other.alias);
    onChooseHosts({ aliases });
  }

  return (
    <>
      <div className="bt-settings__toolbar">
        <span className="bt-settings__note">
          Showing {shownCount} of {hosts.length} in the sidebar.
        </span>
        {shownCount < hosts.length ? (
          <button type="button" className="bt-button" onClick={() => onChooseHosts({ all: true })}>
            Show all
          </button>
        ) : null}
        <button type="button" className="bt-button" onClick={testAll} disabled={busy}>
          {busy ? 'Testing…' : 'Test all'}
        </button>
      </div>
      <div className="bt-settings__tablewrap">
        <table className="bt-settings__table">
          <thead>
            <tr>
              <th scope="col">Show</th>
              <th scope="col">Host</th>
              <th scope="col">Address</th>
              <th scope="col">User</th>
              <th scope="col">Port</th>
              <th scope="col">Route</th>
              <th scope="col">Key</th>
              <th scope="col">Status</th>
              <th scope="col">
                <span className="bt-sr-only">Test and edit</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {hosts.map((host) => {
              const reason = describeReason(host);
              const result = tests.get(host.id);
              return (
                <tr key={host.id} data-host={host.alias} data-shown={host.shown}>
                  <td>
                    <input
                      type="checkbox"
                      checked={host.shown}
                      aria-label={`Show ${host.alias} in the sidebar`}
                      onChange={(event) => setShown(host, event.currentTarget.checked)}
                    />
                  </td>
                  <th scope="row">
                    {host.alias}
                    {host.alsoInOwnConfig ? (
                      <span
                        className="bt-settings__also"
                        title="belayterm's copy is the one used. Your own entry in ~/.ssh/config stays, and fills in anything you clear here."
                      >
                        {' '}
                        also in your ~/.ssh/config
                      </span>
                    ) : null}
                  </th>
                  <td>{host.address}</td>
                  <td>{host.user}</td>
                  <td>{host.port}</td>
                  <td className="bt-settings__route">{routeText(host)}</td>
                  <td className="bt-settings__key">{host.keyFiles.length > 0 ? host.keyFiles.join(', ') : 'Any key in the agent'}</td>
                  <td
                    className="bt-settings__status"
                    data-state={host.state}
                    data-test={result === undefined ? undefined : result.phase === 'running' ? 'running' : result.ok ? 'ok' : 'failed'}
                    title={reason ?? undefined}
                    aria-live="polite"
                  >
                    {result?.phase === 'done' ? (
                      <>
                        <span aria-hidden="true" className="bt-settings__glyph">
                          {result.ok ? '✓' : '✕'}
                        </span>{' '}
                        {result.text}
                      </>
                    ) : result?.phase === 'running' ? (
                      'testing…'
                    ) : (
                      <>
                        <span aria-hidden="true" className="bt-settings__glyph">
                          {HOST_STATE_GLYPH[host.state]}
                        </span>{' '}
                        {HOST_STATE_LABEL[host.state]}
                        {/* "failed" alone is a dead end; the reason is on screen, as in the sidebar. */}
                        {reason !== null && (host.state === 'failed' || host.state === 'offline') ? `: ${reason}` : null}
                      </>
                    )}
                  </td>
                  <td className="bt-settings__actions">
                    <button
                      type="button"
                      className="bt-button bt-settings__test"
                      disabled={result?.phase === 'running'}
                      onClick={() => test(host)}
                      aria-label={`Test ${host.alias}`}
                    >
                      Test
                    </button>
                    {host.editable ? (
                      <button
                        type="button"
                        className="bt-button bt-settings__edit"
                        onClick={() => onEditHost(host)}
                        aria-label={`Edit ${host.alias}`}
                      >
                        Edit
                      </button>
                    ) : host.adoptable && onAdoptHost !== undefined ? (
                      <button
                        type="button"
                        className="bt-button bt-settings__adopt"
                        onClick={() => void adopt(host)}
                        aria-label={`Edit ${host.alias}`}
                        title="One of your own hosts: belayterm first asks to copy it into its own file, then you can edit it here. Your ~/.ssh/config is not changed."
                      >
                        Edit
                      </button>
                    ) : null}
                    {adoptNotes.get(host.id) !== undefined ? (
                      <span className="bt-settings__note" role="status">
                        {adoptNotes.get(host.id)}
                      </span>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function SettingsDialog({
  hosts,
  appearance,
  onSetAppearance,
  updates,
  onSetUpdateCheck,
  onChooseHosts,
  onConnectHost,
  onDisconnectHost,
  onEditHost,
  onAdoptHost,
  onSetCloudEnabled,
  pasteCheck,
  onSetPasteCheck,
  systemMeter,
  onSetSystemMeter,
  onClose,
}: SettingsDialogProps): JSX.Element {
  const cloudHosts = hosts.filter((host) => host.cloud !== null);
  return (
    <Dialog
      title="Settings"
      wide
      onDismiss={onClose}
      footer={
        <button type="button" className="bt-button bt-button--primary" onClick={onClose} autoFocus>
          Done
        </button>
      }
    >
      <section className="bt-settings__section" aria-labelledby="bt-settings-appearance">
        <h3 id="bt-settings-appearance" className="bt-settings__heading">
          Appearance
        </h3>
        <AppearanceSwitch state={appearance} onChange={onSetAppearance} />
        {typeof systemMeter === 'boolean' && onSetSystemMeter !== undefined ? (
          <label className="bt-settings__check">
            <input
              type="checkbox"
              className="bt-settings__meter"
              checked={systemMeter}
              onChange={(event) => onSetSystemMeter(event.currentTarget.checked)}
            />{' '}
            Show this computer&apos;s CPU and memory use in the sidebar
          </label>
        ) : null}
      </section>

      <section className="bt-settings__section" aria-labelledby="bt-settings-updates">
        <h3 id="bt-settings-updates" className="bt-settings__heading">
          Updates
        </h3>
        <label className="bt-settings__check">
          <input
            type="checkbox"
            checked={updates?.enabled ?? false}
            disabled={updates === null}
            onChange={(event) => onSetUpdateCheck(event.currentTarget.checked)}
          />{' '}
          Tell me when a new version is available
        </label>
        <p className="bt-settings__note">
          Every few hours belayterm asks GitHub for the latest release number. It sends nothing about
          you or your hosts, and never installs anything by itself.
        </p>
      </section>

      {pasteCheck !== undefined && onSetPasteCheck !== undefined ? (
        <section className="bt-settings__section" aria-labelledby="bt-settings-paste">
          <h3 id="bt-settings-paste" className="bt-settings__heading">
            Pasting
          </h3>
          <div role="radiogroup" aria-labelledby="bt-settings-paste">
            {PASTE_CHECKS.map((check) => (
              <label key={check} className="bt-settings__check">
                <input
                  type="radio"
                  name="bt-paste-check"
                  value={check}
                  checked={pasteCheck === check}
                  onChange={() => onSetPasteCheck(check)}
                />{' '}
                {PASTE_CHECK_LABEL[check]}
              </label>
            ))}
          </div>
          <p className="bt-settings__note">
            A paste waits in a box above the terminal, where you can see and edit it, until you press
            Enter. Either way, belayterm then says how much it pasted, so a paste into a password
            prompt, which shows nothing, is not a guess.
          </p>
        </section>
      ) : null}

      <section className="bt-settings__section" aria-labelledby="bt-settings-connections">
        <h3 id="bt-settings-connections" className="bt-settings__heading">
          Connections
        </h3>
        <p className="bt-settings__note">
          Read from <code>~/.ssh/config</code>, which stays the one place they are defined. Choosing
          which to show changes nothing there. Test logs in and out again, to say whether a host
          works and why not. <strong>Edit</strong> a host of your own and belayterm first asks to copy
          it into its own file, <code>~/.ssh/belayterm.conf</code>; your <code>~/.ssh/config</code> is
          never changed. belayterm uses your SSH agent and never stores keys or passwords.
        </p>
        <ConnectionsTable
          hosts={hosts}
          onChooseHosts={onChooseHosts}
          onConnectHost={onConnectHost}
          onDisconnectHost={onDisconnectHost}
          onEditHost={onEditHost}
          onAdoptHost={onAdoptHost}
        />
      </section>

      {cloudHosts.length > 0 && onSetCloudEnabled !== undefined ? (
        <section className="bt-settings__section" aria-labelledby="bt-settings-cloud">
          <h3 id="bt-settings-cloud" className="bt-settings__heading">
            Cloud servers
          </h3>
          <CloudServers hosts={cloudHosts} onSetCloudEnabled={onSetCloudEnabled} />
        </section>
      ) : null}

      <NotificationSettings />

      <AiSettings />

      {/* Owner 2026-12-27: for developers who want their own agents to see the sessions; not
          something most people need, so it sits under Advanced, closed. */}
      <details className="bt-settings__advanced">
        <summary className="bt-settings__heading bt-settings__advanced-summary">Advanced</summary>
        <AgentBridgeSettings />
      </details>
    </Dialog>
  );
}
