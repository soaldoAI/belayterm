/**
 * Download a newer release's installer into the Downloads folder, and check it before saying
 * it is there (owner, 2026-12-26: "it should just start downloading as soon as Download is
 * clicked", rather than hand a link to the browser, which opens a tab and may ask first).
 *
 * It fetches only two files, both named here from fixed strings and a version number:
 * the release's SHA256SUMS.txt, then this platform's installer. The installer is written to a
 * `.part` file while it is hashed, and keeps its real name only once its SHA-256 matches the
 * sum the release lists for it. Anything else (no sum, a different sum, a size no installer
 * has, a host GitHub never serves releases from) removes the `.part` and leaves nothing.
 *
 * It never runs or installs what it saved: that waits for signed builds (CLAUDE.md rule 4).
 * Opening the file is the user's click. The sums come from the same release as the file, so
 * they prove the file arrived whole and as published, not who published it; the same is true
 * of the browser download this replaces.
 */

import { createHash } from "node:crypto";
import { open, rename, rm, chmod } from "node:fs/promises";
import { join } from "node:path";

import type { UpdateDownloadFailure } from "../shared/ipc.js";

import { REPOSITORY, installerName } from "./update-check.js";

/** The largest installer so far is about 130 MB; ten times that is no installer of ours. */
export const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024;
/** SHA256SUMS.txt is a few hundred bytes. */
export const MAX_SUMS_BYTES = 64 * 1024;

/**
 * Where GitHub serves release files from: github.com answers with a redirect to its storage
 * host. A final URL anywhere else is refused before a byte is saved.
 */
export const RELEASE_HOSTS: readonly string[] = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
];

export function releaseFileUrl(version: string, name: string): string {
  return `https://github.com/${REPOSITORY}/releases/download/v${version}/${name}`;
}

/** What the saved file is called: the version in it, so an older download is never overwritten by name alone. */
export function savedName(
  version: string,
  platform: NodeJS.Platform,
  arch: string,
): string {
  return installerName(platform, arch).replace(
    /^belayterm-/,
    `belayterm-${version}-`,
  );
}

/**
 * The sum SHA256SUMS.txt lists for `name`, lower-case hex, or null if it lists none or the
 * file is not in `sha256sum`'s format. One wrong line is skipped, not trusted.
 */
export function sumFor(sums: string, name: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] === name) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

/** The parts of a fetch Response this module reads. Electron's net.fetch in the app. */
export interface DownloadResponse {
  ok: boolean;
  status: number;
  url: string;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
}

export interface DownloadOptions {
  version: string;
  platform: NodeJS.Platform;
  arch: string;
  /** The Downloads folder. */
  directory: string;
  /** GETs a URL, following redirects, no cookies. */
  fetch: (url: string) => Promise<DownloadResponse>;
  /** Bytes so far, and the total when GitHub says it. */
  onProgress: (received: number, total: number | null) => void;
}

export type DownloadResult =
  | { ok: true; path: string; fileName: string }
  | { ok: false; reason: UpdateDownloadFailure };

/** What one read of a body gives. Spelled out: the DOM's name for it is not in Node's types. */
type ReadResult = Awaited<
  ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>
>;

class Stop extends Error {
  constructor(readonly reason: UpdateDownloadFailure) {
    super(reason);
    this.name = "Stop";
  }
}

function fromReleaseHost(response: DownloadResponse): boolean {
  try {
    const url = new URL(response.url);
    return url.protocol === "https:" && RELEASE_HOSTS.includes(url.hostname);
  } catch {
    return false;
  }
}

async function get(
  options: DownloadOptions,
  url: string,
): Promise<DownloadResponse> {
  let response: DownloadResponse;
  try {
    response = await options.fetch(url);
  } catch {
    throw new Stop("network");
  }
  if (!response.ok || response.body === null) {
    throw new Stop("network");
  }
  if (!fromReleaseHost(response)) {
    throw new Stop("refused");
  }
  return response;
}

/** Reads a whole small body, refusing one past `limit` bytes. */
async function readSmall(
  body: ReadableStream<Uint8Array>,
  limit: number,
): Promise<string> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let next: ReadResult;
    try {
      next = await reader.read();
    } catch {
      throw new Stop("network");
    }
    if (next.done) {
      break;
    }
    size += next.value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new Stop("refused");
    }
    chunks.push(next.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * A release version as the update check accepts one: three small numbers. Checked here as
 * well, because the version becomes part of a file name in the Downloads folder, and no
 * slash or `..` may ever reach that name (approved scope, owner 2026-12-26).
 */
const PLAIN_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

export async function downloadInstaller(
  options: DownloadOptions,
): Promise<DownloadResult> {
  if (!PLAIN_VERSION.test(options.version)) {
    return { ok: false, reason: "refused" };
  }
  const name = installerName(options.platform, options.arch);
  const fileName = savedName(options.version, options.platform, options.arch);
  const finalPath = join(options.directory, fileName);
  const partPath = `${finalPath}.part`;
  let wrote = false;
  try {
    // The sum first: a release that lists none for this file gets no download at all.
    const sums = await readSmall(
      (await get(options, releaseFileUrl(options.version, "SHA256SUMS.txt")))
        .body!,
      MAX_SUMS_BYTES,
    );
    const expected = sumFor(sums, name);
    if (expected === null) {
      throw new Stop("checksum");
    }

    const response = await get(options, releaseFileUrl(options.version, name));
    const declared = Number(response.headers.get("content-length"));
    const total =
      Number.isSafeInteger(declared) && declared > 0 ? declared : null;
    if (total !== null && total > MAX_INSTALLER_BYTES) {
      throw new Stop("refused");
    }

    // A `.part` left by an earlier attempt that was cut off is ours to replace.
    await rm(partPath, { force: true });
    let file;
    try {
      file = await open(partPath, "wx", 0o644);
    } catch {
      throw new Stop("disk");
    }
    wrote = true;
    const hash = createHash("sha256");
    let received = 0;
    try {
      const reader = response.body!.getReader();
      for (;;) {
        let next: ReadResult;
        try {
          next = await reader.read();
        } catch {
          throw new Stop("network");
        }
        if (next.done) {
          break;
        }
        received += next.value.byteLength;
        if (received > MAX_INSTALLER_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Stop("refused");
        }
        hash.update(next.value);
        try {
          await file.write(next.value);
        } catch {
          await reader.cancel().catch(() => undefined);
          throw new Stop("disk");
        }
        options.onProgress(received, total);
      }
    } finally {
      await file.close().catch(() => undefined);
    }

    if (hash.digest("hex") !== expected) {
      throw new Stop("checksum");
    }
    try {
      if (options.platform === "linux") {
        // An AppImage runs only when it is executable; the browser leaves that to the user.
        await chmod(partPath, 0o755);
      }
      await rename(partPath, finalPath);
    } catch {
      throw new Stop("disk");
    }
    return { ok: true, path: finalPath, fileName };
  } catch (error) {
    if (wrote) {
      await rm(partPath, { force: true }).catch(() => undefined);
    }
    return { ok: false, reason: error instanceof Stop ? error.reason : "disk" };
  }
}
