/**
 * "belayterm 0.1.6 is available": the corner notice main's update check raises.
 *
 * It holds a version number, how far the download has got, and the saved file's name. Every
 * button hands main a fixed word (`settings:openUpdate`): main fetches, checks and opens the
 * file it chose itself, so nothing on this page can steer the download anywhere. "Later"
 * hides it until the download moves on (saved, or failed), a newer version, or the next start.
 */

import type { JSX } from "react";
import type {
  UpdateDownload,
  UpdateDownloadFailure,
  UpdateLink,
} from "../../shared/ipc";
import "./UpdateNotice.css";

interface UpdateNoticeProps {
  version: string;
  download: UpdateDownload;
  onOpen: (which: UpdateLink) => void;
  onLater: () => void;
}

/**
 * A .dmg or .exe cannot replace belayterm while it runs, so main quits once the installer has
 * opened (installer-open.ts); the button says so. Linux shows the file in its folder instead.
 */
export function installsByQuitting(fileName: string): boolean {
  return /\.(?:dmg|exe)$/i.test(fileName);
}

const FAILURE_TEXT: Record<UpdateDownloadFailure, string> = {
  network: "The download did not finish. Check your internet connection.",
  checksum: "The file did not match the release's checksum, so it was deleted.",
  refused:
    "GitHub sent something that is not a belayterm installer, so nothing was saved.",
  disk: "It could not be saved in your Downloads folder.",
};

export function UpdateNotice({
  version,
  download,
  onOpen,
  onLater,
}: UpdateNoticeProps): JSX.Element {
  const later = (
    <button type="button" className="bt-button" onClick={onLater}>
      Later
    </button>
  );
  return (
    <aside
      className="bt-update"
      role="status"
      aria-label="Update available"
      data-download={download.phase}
    >
      {download.phase === "downloading" ? (
        <>
          <p className="bt-update__text">
            Downloading <strong>belayterm {version}</strong>
            {download.percent === null ? "…" : ` — ${download.percent}%`}
          </p>
          <progress
            className="bt-update__progress"
            max={100}
            value={download.percent ?? undefined}
            aria-label="Download progress"
          />
          <div className="bt-update__actions">{later}</div>
        </>
      ) : download.phase === "ready" ? (
        <>
          <p className="bt-update__text">
            <strong>belayterm {version}</strong> is in your Downloads folder,
            checked.
          </p>
          <p className="bt-update__hint">
            {installsByQuitting(download.fileName)
              ? `${download.fileName}. belayterm closes so the installer can replace it. Your sessions keep running on your servers: reconnect after installing.`
              : `${download.fileName}. Show it in its folder, quit belayterm, then use the new file.`}
          </p>
          <div className="bt-update__actions">
            <button
              type="button"
              className="bt-button bt-button--primary"
              onClick={() => onOpen("open")}
            >
              {installsByQuitting(download.fileName)
                ? "Install (closes belayterm)"
                : "Show in folder"}
            </button>
            {later}
          </div>
        </>
      ) : download.phase === "failed" ? (
        <>
          <p className="bt-update__text">
            <strong>belayterm {version}</strong> could not be downloaded.
          </p>
          <p className="bt-update__hint">{FAILURE_TEXT[download.reason]}</p>
          <div className="bt-update__actions">
            <button
              type="button"
              className="bt-button bt-button--primary"
              onClick={() => onOpen("download")}
            >
              Try again
            </button>
            <button
              type="button"
              className="bt-button"
              onClick={() => onOpen("browser")}
            >
              Use the browser
            </button>
            {later}
          </div>
        </>
      ) : (
        <>
          <p className="bt-update__text">
            <strong>belayterm {version}</strong> is available.
          </p>
          <div className="bt-update__actions">
            <button
              type="button"
              className="bt-button bt-button--primary"
              onClick={() => onOpen("download")}
            >
              Download
            </button>
            <button
              type="button"
              className="bt-button"
              onClick={() => onOpen("notes")}
            >
              What&apos;s new
            </button>
            {later}
          </div>
        </>
      )}
    </aside>
  );
}
