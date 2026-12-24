/**
 * The first-start question (RTM F-12, owner 2026-12-23): belayterm found hosts in
 * `~/.ssh/config`; show them all, or pick some? The same choice stays in Settings →
 * Connections afterwards. Nothing in `~/.ssh` changes either way, and the dialog says so.
 */
import { useState } from 'react';
import type { JSX } from 'react';
import type { HostChoice } from '../../shared/ipc';
import type { Host } from '../types';
import { Dialog } from './Dialog';
import './HostChoiceDialog.css';

interface HostChoiceDialogProps {
  hosts: readonly Host[];
  onChoose: (choice: HostChoice) => void;
}

export function HostChoiceDialog({ hosts, onChoose }: HostChoiceDialogProps): JSX.Element {
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set(hosts.map((host) => host.alias)));
  const count = hosts.length;
  const all = (): void => onChoose({ all: true });

  const toggle = (alias: string, on: boolean): void => {
    setPicked((previous) => {
      const next = new Set(previous);
      if (on) {
        next.add(alias);
      } else {
        next.delete(alias);
      }
      return next;
    });
  };

  return (
    <Dialog
      title="Which hosts should belayterm show?"
      // Dismissing is not a decision: it shows everything, as before, and asks again next time.
      onDismiss={all}
      footer={
        picking ? (
          <>
            <button type="button" className="bt-button" onClick={() => setPicking(false)}>
              Back
            </button>
            <button
              type="button"
              className="bt-button bt-button--primary"
              onClick={() => onChoose({ aliases: hosts.filter((host) => picked.has(host.alias)).map((host) => host.alias) })}
            >
              {picked.size === 1 ? 'Show 1 host' : `Show ${String(picked.size)} hosts`}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="bt-button" onClick={() => setPicking(true)}>
              Choose…
            </button>
            <button type="button" className="bt-button bt-button--primary" onClick={all} autoFocus data-autofocus>
              {count === 1 ? 'Show it' : `Show all ${String(count)}`}
            </button>
          </>
        )
      }
    >
      <p>
        belayterm found {count === 1 ? '1 host' : `${String(count)} hosts`} in your <code>~/.ssh/config</code>.
        Show them all, or choose the ones you work with here?
      </p>
      <p className="bt-hostchoice__note">
        Nothing in <code>~/.ssh</code> changes either way, and <code>ssh</code> works as before. You can change this
        any time in Settings → Connections.
      </p>
      {picking ? (
        <fieldset className="bt-hostchoice__list">
          <legend className="bt-sr-only">Hosts to show</legend>
          <div className="bt-hostchoice__bulk">
            <button type="button" className="bt-button" onClick={() => setPicked(new Set(hosts.map((host) => host.alias)))}>
              Select all
            </button>
            <button type="button" className="bt-button" onClick={() => setPicked(new Set())}>
              Select none
            </button>
          </div>
          {hosts.map((host) => (
            <label key={host.id} className="bt-hostchoice__item">
              <input
                type="checkbox"
                checked={picked.has(host.alias)}
                onChange={(event) => toggle(host.alias, event.currentTarget.checked)}
              />{' '}
              <span className="bt-hostchoice__alias">{host.alias}</span>{' '}
              <span className="bt-hostchoice__address">{host.address}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
    </Dialog>
  );
}
