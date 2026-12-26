/**
 * The in-app download (main/update-download.ts): the installer is saved only once its
 * SHA-256 matches the release's SHA256SUMS.txt, and every other outcome leaves no file.
 */
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  downloadInstaller,
  MAX_INSTALLER_BYTES,
  RELEASE_HOSTS,
  releaseFileUrl,
  savedName,
  sumFor,
  type DownloadOptions,
  type DownloadResponse,
} from "../../src/main/update-download";

const INSTALLER = Buffer.from(
  "a stand-in for belayterm-mac-arm64.dmg\n".repeat(500),
);
const sha = (data: Buffer): string =>
  createHash("sha256").update(data).digest("hex");
const storage = new URL(releaseFileUrl("0.1.11", "belayterm-mac-arm64.dmg"));
storage.hostname = RELEASE_HOSTS[2] ?? "";
const STORAGE = storage.toString();

function body(data: Buffer, chunk = 4096): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= data.length) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(data.subarray(offset, offset + chunk)));
      offset += chunk;
    },
  });
}

function respond(
  data: Buffer,
  extra: Partial<DownloadResponse> = {},
): DownloadResponse {
  return {
    ok: true,
    status: 200,
    url: STORAGE,
    headers: {
      get: (name) => (name === "content-length" ? String(data.length) : null),
    },
    body: body(data),
    ...extra,
  };
}

let directory: string;
let asked: string[];
let progress: Array<[number, number | null]>;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "bt-download-"));
  asked = [];
  progress = [];
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function options(
  files: Record<string, () => DownloadResponse | Promise<DownloadResponse>>,
  extra: Partial<DownloadOptions> = {},
): DownloadOptions {
  return {
    version: "0.1.11",
    platform: "darwin",
    arch: "arm64",
    directory,
    fetch: (url) => {
      asked.push(url);
      const name = url.slice(url.lastIndexOf("/") + 1);
      const make = files[name];
      return make === undefined
        ? Promise.resolve(
            respond(Buffer.from("Not Found"), { ok: false, status: 404 }),
          )
        : Promise.resolve(make());
    },
    onProgress: (received, total) => progress.push([received, total]),
    ...extra,
  };
}

const sums = (sum: string): Buffer =>
  Buffer.from(
    `${"0".repeat(64)}  belayterm-linux-amd64.deb\n${sum}  belayterm-mac-arm64.dmg\n${"f".repeat(64)}  belayterm-windows-setup.exe\n`,
  );

describe("reading SHA256SUMS.txt", () => {
  it("finds the line for one file, in sha256sum format", () => {
    expect(
      sumFor(sums(sha(INSTALLER)).toString(), "belayterm-mac-arm64.dmg"),
    ).toBe(sha(INSTALLER));
    expect(
      sumFor(
        `${"A".repeat(64)} *belayterm-mac-x64.dmg`,
        "belayterm-mac-x64.dmg",
      ),
    ).toBe("a".repeat(64));
  });

  it("answers null for a file it does not list, or a line that is not a sum", () => {
    expect(
      sumFor(sums(sha(INSTALLER)).toString(), "belayterm-mac-x64.dmg"),
    ).toBeNull();
    expect(
      sumFor("abc  belayterm-mac-arm64.dmg", "belayterm-mac-arm64.dmg"),
    ).toBeNull();
    expect(sumFor("", "belayterm-mac-arm64.dmg")).toBeNull();
  });
});

describe("downloading the installer", () => {
  it("asks only for the sums and the installer, at URLs built from the version", async () => {
    const result = await downloadInstaller(
      options({
        "SHA256SUMS.txt": () => respond(sums(sha(INSTALLER))),
        "belayterm-mac-arm64.dmg": () => respond(INSTALLER),
      }),
    );
    expect(result.ok).toBe(true);
    expect(asked).toEqual([
      releaseFileUrl("0.1.11", "SHA256SUMS.txt"),
      releaseFileUrl("0.1.11", "belayterm-mac-arm64.dmg"),
    ]);
  });

  it("saves a file that matches its sum, under a name with the version in it", async () => {
    const result = await downloadInstaller(
      options({
        "SHA256SUMS.txt": () => respond(sums(sha(INSTALLER))),
        "belayterm-mac-arm64.dmg": () => respond(INSTALLER),
      }),
    );
    expect(result).toEqual({
      ok: true,
      path: join(directory, "belayterm-0.1.11-mac-arm64.dmg"),
      fileName: "belayterm-0.1.11-mac-arm64.dmg",
    });
    expect(
      readFileSync(join(directory, "belayterm-0.1.11-mac-arm64.dmg")).equals(
        INSTALLER,
      ),
    ).toBe(true);
    expect(readdirSync(directory)).toEqual(["belayterm-0.1.11-mac-arm64.dmg"]);
  });

  it("reports progress against the size GitHub gives", async () => {
    await downloadInstaller(
      options({
        "SHA256SUMS.txt": () => respond(sums(sha(INSTALLER))),
        "belayterm-mac-arm64.dmg": () => respond(INSTALLER),
      }),
    );
    expect(progress.length).toBeGreaterThan(1);
    expect(progress.at(-1)).toEqual([INSTALLER.length, INSTALLER.length]);
  });

  it("deletes a file whose sum does not match, and says why", async () => {
    const result = await downloadInstaller(
      options({
        "SHA256SUMS.txt": () => respond(sums("1".repeat(64))),
        "belayterm-mac-arm64.dmg": () => respond(INSTALLER),
      }),
    );
    expect(result).toEqual({ ok: false, reason: "checksum" });
    expect(readdirSync(directory)).toEqual([]);
  });

  it("downloads nothing when the release lists no sum for this file", async () => {
    const result = await downloadInstaller(
      options({
        "SHA256SUMS.txt": () =>
          respond(
            Buffer.from(`${"0".repeat(64)}  belayterm-linux-amd64.deb\n`),
          ),
        "belayterm-mac-arm64.dmg": () => respond(INSTALLER),
      }),
    );
    expect(result).toEqual({ ok: false, reason: "checksum" });
    expect(asked).toHaveLength(1);
  });

  it("downloads nothing when the release has no SHA256SUMS.txt", async () => {
    const result = await downloadInstaller(
      options({ "belayterm-mac-arm64.dmg": () => respond(INSTALLER) }),
    );
    expect(result).toEqual({ ok: false, reason: "network" });
    expect(asked).toHaveLength(1);
  });

  it("refuses a file served from a host GitHub never uses for releases", async () => {
    const result = await downloadInstaller(
      options({
        "SHA256SUMS.txt": () => respond(sums(sha(INSTALLER))),
        "belayterm-mac-arm64.dmg": () =>
          respond(INSTALLER, {
            url: "https://attacker.example.com/belayterm-mac-arm64.dmg",
          }),
      }),
    );
    expect(result).toEqual({ ok: false, reason: "refused" });
    expect(readdirSync(directory)).toEqual([]);
  });

  it("refuses a version that is not three numbers, before asking for anything", async () => {
    for (const version of ["../../evil", "0.1.11/../../x", "0.1", "v0.1.11", "0.1.11 "]) {
      const result = await downloadInstaller(options({}, { version }));
      expect(result, version).toEqual({ ok: false, reason: "refused" });
    }
    expect(asked).toEqual([]);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("refuses sums served over plain http, even from a release host", async () => {
    const result = await downloadInstaller(
      options({
        "SHA256SUMS.txt": () =>
          respond(sums(sha(INSTALLER)), {
            url: STORAGE.replace(/^https:/, "http:"),
          }),
      }),
    );
    expect(result).toEqual({ ok: false, reason: "refused" });
  });

  it("refuses a size no installer has, before saving anything", async () => {
    const result = await downloadInstaller(
      options({
        "SHA256SUMS.txt": () => respond(sums(sha(INSTALLER))),
        "belayterm-mac-arm64.dmg": () =>
          respond(INSTALLER, {
            headers: { get: () => String(MAX_INSTALLER_BYTES + 1) },
          }),
      }),
    );
    expect(result).toEqual({ ok: false, reason: "refused" });
    expect(readdirSync(directory)).toEqual([]);
  });

  it("leaves no file when the connection drops partway", async () => {
    let sent = 0;
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        if (sent > 2) {
          controller.error(new Error("connection reset"));
          return;
        }
        controller.enqueue(new Uint8Array(4096));
      },
    });
    const result = await downloadInstaller(
      options({
        "SHA256SUMS.txt": () => respond(sums(sha(INSTALLER))),
        "belayterm-mac-arm64.dmg": () => respond(INSTALLER, { body: broken }),
      }),
    );
    expect(result).toEqual({ ok: false, reason: "network" });
    expect(readdirSync(directory)).toEqual([]);
  });

  it("says network, not a crash, when the request itself fails", async () => {
    const result = await downloadInstaller(
      options({}, { fetch: () => Promise.reject(new Error("offline")) }),
    );
    expect(result).toEqual({ ok: false, reason: "network" });
  });

  it("makes the Linux AppImage executable, as a user would have to", async () => {
    const appimage = Buffer.from("an AppImage");
    const result = await downloadInstaller(
      options(
        {
          "SHA256SUMS.txt": () =>
            respond(
              Buffer.from(
                `${sha(appimage)}  belayterm-linux-x86_64.AppImage\n`,
              ),
            ),
          "belayterm-linux-x86_64.AppImage": () => respond(appimage),
        },
        { platform: "linux", arch: "x64" },
      ),
    );
    expect(result.ok).toBe(true);
    if (process.platform !== "win32") {
      expect(
        statSync(join(directory, savedName("0.1.11", "linux", "x64"))).mode &
          0o111,
      ).not.toBe(0);
    }
  });
});
