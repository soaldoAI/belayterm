/**
 * The loud, blocking error for a changed or revoked host key (CLAUDE.md security rule 5:
 * "a changed host key is a loud, blocking error — never a silent accept").
 *
 * Blocking means two things here. The connection was already refused in the main process,
 * before this dialog existed — nothing in the renderer could have let it through. And the
 * dialog offers NO way to proceed: there is one button and it dismisses the message. Trusting
 * a new key is done by the user, outside this app, after checking with whoever runs the
 * host. A "connect anyway" button is the feature this dialog exists not to have.
 */

import type { JSX } from 'react';
import type { Host } from '../types';
import { Dialog } from './Dialog';
import './HostKeyAlertDialog.css';

interface HostKeyAlertDialogProps {
  host: Host;
  onAcknowledge: () => void;
}

export function HostKeyAlertDialog({ host, onAcknowledge }: HostKeyAlertDialogProps): JSX.Element {
  const revoked = host.reason === 'host-key-revoked';
  // When a jump host is the one that failed verification, the warning is about IT.
  const subject = host.failedHop ?? host.alias;

  return (
    <Dialog
      title={revoked ? `Revoked host key: ${subject}` : `Host key has changed: ${subject}`}
      onDismiss={onAcknowledge}
      footer={
        <button type="button" className="bt-button bt-button--primary" onClick={onAcknowledge}>
          OK — not connected
        </button>
      }
    >
      <div className="bt-hostkey" role="alert">
        <p className="bt-hostkey__headline">
          belayterm refused to connect{host.failedHop === null ? '' : ` to ${host.alias}`}.
        </p>
        {revoked ? (
          <p>
            <strong>{subject}</strong> presented a key that your <code>known_hosts</code> marks
            as revoked.
          </p>
        ) : (
          <p>
            <strong>{subject}</strong> presented a different key from the one recorded in your{' '}
            <code>known_hosts</code>.
          </p>
        )}
        <p>
          That happens when a server is reinstalled. It also happens when something between
          you and the server is impersonating it. belayterm cannot tell which, so it does not
          guess, and there is no option here to connect anyway.
        </p>
        <p>
          Confirm the host&rsquo;s current key with whoever administers it. If the change is
          genuine, update <code>known_hosts</code> yourself with <code>ssh-keygen -R</code> and
          a fresh <code>ssh</code> connection, then try again here.
        </p>
      </div>
    </Dialog>
  );
}
