/**
 * "belayterm 0.1.6 is available": the corner notice main's update check raises.
 *
 * It holds a version number and nothing else. Both buttons hand main a fixed word
 * (`settings:openUpdate`), and main opens the github.com link it built itself, so nothing on
 * this page can steer the download anywhere. "Later" hides it until a newer version, or the
 * next start.
 */

import type { JSX } from 'react';
import './UpdateNotice.css';

interface UpdateNoticeProps {
  version: string;
  onDownload: () => void;
  onNotes: () => void;
  onLater: () => void;
}

export function UpdateNotice({ version, onDownload, onNotes, onLater }: UpdateNoticeProps): JSX.Element {
  return (
    <aside className="bt-update" role="status" aria-label="Update available">
      <p className="bt-update__text">
        <strong>belayterm {version}</strong> is available.
      </p>
      <div className="bt-update__actions">
        <button type="button" className="bt-button bt-button--primary" onClick={onDownload}>
          Download
        </button>
        <button type="button" className="bt-button" onClick={onNotes}>
          What&apos;s new
        </button>
        <button type="button" className="bt-button" onClick={onLater}>
          Later
        </button>
      </div>
    </aside>
  );
}
