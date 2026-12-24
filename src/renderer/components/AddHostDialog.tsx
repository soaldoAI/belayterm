/**
 * Add host (DESIGN §4.2): pick a kind of server, fill in a few boxes, see the exact lines that
 * will be written, and add.
 *
 * Everything that matters happens in main. This form sends FIELDS; main checks each one,
 * builds the `Host` block from a fixed template (nobody types a ProxyCommand), shows the user
 * the text once more in its own native dialog, and only then appends it to
 * `~/.ssh/belayterm.conf`. The preview here is main's text, not a guess made in the page.
 *
 * "Ask an AI" is the same form filled from pasted text: main parses it into fields and refuses
 * anything the templates cannot say, so a pasted block can never add more than a typed one.
 */

import { useEffect, useRef, useState } from "react";
import type { JSX } from "react";
import type {
  HostTemplate,
  NewHost,
  NewHostErrors,
  NewHostField,
  NewHostPreview,
} from "../../shared/ipc";
import {
  addNewHost,
  parsePastedHost,
  previewEditHost,
  previewNewHost,
  removeHost,
  saveEditedHost,
} from "../api/bridge";
import { Dialog } from "./Dialog";
import "./AddHostDialog.css";

interface AddHostDialogProps {
  /** Called after main has written the host, so the list can be read again. */
  onAdded: (alias: string) => void;
  onClose: () => void;
  /**
   * RTM F-12b: edit a host belayterm added, from main's own reading of its block. The same
   * fields and checks as Add host; main rewrites that one block, after its own dialog.
   */
  edit?: { id: string; host: NewHost };
}

const TEMPLATES: readonly {
  value: HostTemplate;
  label: string;
  note: string;
}[] = [
  {
    value: "plain",
    label: "Server",
    note: "Reached directly: a VPS, a home server, an Azure or GCP VM with an address, a Tailscale machine.",
  },
  {
    value: "jump",
    label: "Via jump host",
    note: "Reached through another server you can already connect to (a bastion).",
  },
  {
    value: "aws-ssm",
    label: "AWS",
    note: "An EC2 instance through AWS Session Manager, with no SSH port open. Needs the AWS CLI and the Session Manager plugin.",
  },
  {
    value: "gcp-iap",
    label: "Google Cloud",
    note: "A Compute Engine VM through IAP, with no public address. Needs the gcloud CLI.",
  },
];

interface FieldSpec {
  field: NewHostField;
  label: string;
  placeholder: string;
  optional?: boolean;
}

const COMMON_START: readonly FieldSpec[] = [
  {
    field: "alias",
    label: "Name",
    placeholder: "web1 — what you will call it",
  },
];
const COMMON_END: readonly FieldSpec[] = [
  { field: "user", label: "User", placeholder: "ubuntu" },
  {
    field: "identityFile",
    label: "Key file",
    placeholder: "~/.ssh/id_ed25519 — empty to use your SSH agent",
    optional: true,
  },
];

const FIELDS: Record<HostTemplate, readonly FieldSpec[]> = {
  plain: [
    ...COMMON_START,
    {
      field: "hostName",
      label: "Address",
      placeholder: "10.0.0.42 or server.example.com",
    },
    ...COMMON_END,
    { field: "port", label: "Port", placeholder: "22", optional: true },
  ],
  jump: [
    ...COMMON_START,
    {
      field: "hostName",
      label: "Address",
      placeholder: "as seen from the jump host, e.g. 10.0.0.50",
    },
    {
      field: "jumpHost",
      label: "Jump host",
      placeholder: "bastion — a name from your config, or alice@10.0.0.1",
    },
    ...COMMON_END,
    { field: "port", label: "Port", placeholder: "22", optional: true },
  ],
  "aws-ssm": [
    ...COMMON_START,
    {
      field: "hostName",
      label: "Instance id",
      placeholder: "i-0123456789abcdef0",
    },
    { field: "region", label: "Region", placeholder: "ap-southeast-2" },
    {
      field: "profile",
      label: "AWS profile",
      placeholder: "empty for the default profile",
      optional: true,
    },
    ...COMMON_END,
  ],
  "gcp-iap": [
    ...COMMON_START,
    { field: "hostName", label: "Instance name", placeholder: "my-instance" },
    { field: "project", label: "Project id", placeholder: "my-project-123" },
    { field: "zone", label: "Zone", placeholder: "australia-southeast1-a" },
    ...COMMON_END,
  ],
};

/** What the user has typed, as text, whatever the template. */
type Draft = Record<NewHostField, string>;

const EMPTY: Draft = {
  alias: "",
  hostName: "",
  user: "",
  port: "",
  identityFile: "",
  jumpHost: "",
  region: "",
  profile: "",
  project: "",
  zone: "",
};

/** The draft as a NewHost: fields the template does not use are null, empty optionals too. */
export function toNewHost(template: HostTemplate, draft: Draft): NewHost {
  const used = new Set(FIELDS[template].map((spec) => spec.field));
  const text = (field: NewHostField): string | null => {
    const value = draft[field].trim();
    return used.has(field) && value !== "" ? value : null;
  };
  const port = text("port");
  return {
    template,
    alias: draft.alias.trim(),
    hostName: draft.hostName.trim(),
    user: draft.user.trim(),
    // Anything that is not a whole number goes to main as NaN, and main says what is wrong.
    port: port === null ? null : /^\d+$/.test(port) ? Number(port) : Number.NaN,
    identityFile: text("identityFile"),
    jumpHost: text("jumpHost"),
    region: text("region"),
    profile: text("profile"),
    project: text("project"),
    zone: text("zone"),
  };
}

function fromNewHost(host: NewHost): Draft {
  return {
    alias: host.alias,
    hostName: host.hostName,
    user: host.user,
    port: host.port === null ? "" : String(host.port),
    identityFile: host.identityFile ?? "",
    jumpHost: host.jumpHost ?? "",
    region: host.region ?? "",
    profile: host.profile ?? "",
    project: host.project ?? "",
    zone: host.zone ?? "",
  };
}

/** What to paste into an AI chat. Asks for exactly the shape belayterm can read back. */
export const AI_REQUEST = `Write one OpenSSH config "Host" entry for this server, for the belayterm app.

Use only these lines: Host, HostName, User, Port, IdentityFile, ProxyJump, ProxyCommand.
- Host: a short name, letters, digits, dot, dash or underscore, no wildcards.
- For an AWS EC2 instance through Session Manager, HostName is the instance id and the ProxyCommand is exactly:
  aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region <region> --profile <profile>
  (no "sh -c", leave out --profile for the default profile)
- For a Google Cloud VM through IAP, HostName is the instance name and the ProxyCommand is exactly:
  gcloud compute start-iap-tunnel %h %p --listen-on-stdin --project=<project> --zone=<zone>
- No other ProxyCommand, no passwords, no private key contents.
Answer with the entry alone in one code block.

My server: <describe it here: where it runs, its address or instance id, the login name, the key file if any>`;

/** What an edit or remove that did not happen means, in words. Null: say nothing (cancelled). */
function editProblem(
  problem: "write-failed" | "cancelled" | "not-editable" | "connected",
): string | null {
  switch (problem) {
    case "not-editable":
      return "This entry in ~/.ssh/belayterm.conf has changed since it was opened, so belayterm left it alone. Close this and open it again.";
    case "connected":
      return "Disconnect this host first: it is in use, and renaming or removing it would leave that connection behind.";
    case "write-failed":
      return "The change could not be written to ~/.ssh. Nothing was changed.";
    case "cancelled":
      return null;
  }
}

export function AddHostDialog({
  onAdded,
  onClose,
  edit,
}: AddHostDialogProps): JSX.Element {
  const editing = edit !== undefined;
  const [template, setTemplate] = useState<HostTemplate>(
    edit?.host.template ?? "plain",
  );
  const [draft, setDraft] = useState<Draft>(
    edit === undefined ? EMPTY : fromNewHost(edit.host),
  );
  /** Fields the user has left, so errors show after typing, not before. */
  const [touched, setTouched] = useState<ReadonlySet<NewHostField>>(new Set());
  const [preview, setPreview] = useState<NewHostPreview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** After a click on Add, empty boxes say what they need too. */
  const [tried, setTried] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [pasted, setPasted] = useState("");
  const [pasteProblem, setPasteProblem] = useState<string | null>(null);
  const requestRef = useRef<HTMLTextAreaElement>(null);

  // Main's own check and text, asked again as the user types. Only the latest answer counts.
  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      const host = toNewHost(template, draft);
      void (
        edit === undefined
          ? previewNewHost(host)
          : previewEditHost(edit.id, host)
      ).then((answer) => {
        if (current) {
          setPreview(answer);
        }
      });
    }, 150);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [template, draft, edit]);

  const errors: NewHostErrors =
    preview !== null && !preview.ok ? preview.errors : {};
  const ready = preview !== null && preview.ok && !busy;

  function change(field: NewHostField, value: string): void {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setProblem(null);
  }

  function add(): void {
    if (!ready) {
      setTried(true);
      return;
    }
    setBusy(true);
    const host = toNewHost(template, draft);
    if (edit !== undefined) {
      void saveEditedHost(edit.id, host).then((result) => {
        setBusy(false);
        if (result === null) {
          setProblem(
            "belayterm could not reach its main process to save the host.",
          );
        } else if (result.ok) {
          onAdded(host.alias);
        } else if ("errors" in result) {
          setTouched(new Set(FIELDS[template].map((spec) => spec.field)));
          setPreview({ ok: false, errors: result.errors });
        } else {
          setProblem(editProblem(result.problem));
        }
      });
      return;
    }
    void addNewHost(host).then((result) => {
      setBusy(false);
      if (result === null) {
        setProblem(
          "belayterm could not reach its main process to add the host.",
        );
      } else if (result.ok) {
        onAdded(host.alias);
      } else if ("errors" in result) {
        setTouched(new Set(FIELDS[template].map((spec) => spec.field)));
        setPreview({ ok: false, errors: result.errors });
      } else if (result.problem === "config-unsafe") {
        setProblem(
          "~/.ssh/config is writable by other users, so ssh would refuse it. Fix that first: chmod go-w ~/.ssh/config",
        );
      } else if (result.problem === "write-failed") {
        setProblem(
          "The host could not be written to ~/.ssh. Nothing was changed.",
        );
      }
      // 'cancelled': the user said no in main's dialog. The form stays as it was.
    });
  }

  function remove(): void {
    if (edit === undefined) {
      return;
    }
    setBusy(true);
    void removeHost(edit.id).then((result) => {
      setBusy(false);
      if (result === null) {
        setProblem(
          "belayterm could not reach its main process to remove the host.",
        );
      } else if (result.ok) {
        onAdded(edit.id);
      } else if (!("errors" in result)) {
        setProblem(editProblem(result.problem));
      }
    });
  }

  function fillFromPaste(): void {
    setPasteProblem(null);
    void parsePastedHost(pasted).then((result) => {
      if (result === null) {
        setPasteProblem(
          "belayterm could not reach its main process to read this.",
        );
      } else if (!result.ok) {
        setPasteProblem(result.problem);
      } else {
        setTemplate(result.host.template);
        setDraft(fromNewHost(result.host));
        setTouched(
          new Set(FIELDS[result.host.template].map((spec) => spec.field)),
        );
        setAiOpen(false);
        setPasted("");
      }
    });
  }

  function copyRequest(): void {
    const box = requestRef.current;
    if (box === null) {
      return;
    }
    box.focus();
    box.select();
    // The Edit menu's copy, which needs no clipboard permission. If it is unavailable the text
    // stays selected, and ⌘C / Ctrl+C copies it.
    try {
      document.execCommand("copy");
    } catch {
      // Selected is good enough.
    }
  }

  const note =
    TEMPLATES.find((choice) => choice.value === template)?.note ?? "";

  return (
    <Dialog
      title={edit === undefined ? "Add host" : `Edit ${edit.id}`}
      wide
      onDismiss={onClose}
      footer={
        <>
          {editing ? (
            <button
              type="button"
              className="bt-button bt-button--danger bt-addhost__remove"
              disabled={busy}
              onClick={remove}
            >
              Remove host…
            </button>
          ) : null}
          <button type="button" className="bt-button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="bt-button bt-button--primary"
            disabled={busy}
            onClick={add}
          >
            {editing ? "Save…" : "Add host…"}
          </button>
        </>
      }
    >
      <div className="bt-addhost">
        <div
          className="bt-settings__segmented"
          role="radiogroup"
          aria-label="Kind of server"
        >
          {TEMPLATES.map((choice) => (
            <button
              key={choice.value}
              type="button"
              role="radio"
              aria-checked={template === choice.value}
              className="bt-settings__segment"
              data-value={choice.value}
              onClick={() => setTemplate(choice.value)}
            >
              {choice.label}
            </button>
          ))}
        </div>
        <p className="bt-addhost__note">{note}</p>

        <div className="bt-addhost__fields">
          {FIELDS[template].map((spec) => {
            const shown =
              tried ||
              (touched.has(spec.field) && draft[spec.field].trim() !== "");
            const error = shown ? errors[spec.field] : undefined;
            const id = `bt-addhost-${spec.field}`;
            return (
              <label
                key={spec.field}
                className="bt-addhost__field"
                htmlFor={id}
              >
                <span className="bt-addhost__label">
                  {spec.label}
                  {spec.optional === true ? (
                    <span className="bt-addhost__optional"> (optional)</span>
                  ) : null}
                </span>
                <input
                  id={id}
                  className="bt-addhost__input"
                  data-field={spec.field}
                  value={draft[spec.field]}
                  placeholder={spec.placeholder}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoComplete="off"
                  aria-invalid={error !== undefined}
                  onChange={(event) =>
                    change(spec.field, event.currentTarget.value)
                  }
                  onBlur={() =>
                    setTouched((previous) => new Set(previous).add(spec.field))
                  }
                />
                {error !== undefined ? (
                  <span className="bt-addhost__error">{error}</span>
                ) : null}
              </label>
            );
          })}
        </div>

        <section
          className="bt-addhost__preview"
          aria-label="What will be added"
        >
          <h3 className="bt-settings__heading">
            {editing ? "Will replace its entry in " : "Will be added to "}
            <span className="bt-addhost__path">~/.ssh/belayterm.conf</span>
          </h3>
          {preview !== null && preview.ok ? (
            <>
              <pre className="bt-addhost__text">{preview.text}</pre>
              {preview.addsInclude && !editing ? (
                <p className="bt-addhost__note">
                  The first time, belayterm also adds one line,{" "}
                  <code>Include belayterm.conf</code>, to the top of{" "}
                  <code>~/.ssh/config</code>, after saving a backup copy. Then{" "}
                  <code>ssh</code>, VS Code and other tools see these hosts too.
                </p>
              ) : null}
            </>
          ) : (
            <p className="bt-addhost__note">
              Fill in the boxes above to see the exact lines.
            </p>
          )}
          <p className="bt-addhost__note">
            belayterm never stores passwords or keys: a key file is only named,
            and your SSH agent does the rest. The first time you connect,
            belayterm asks you to check the server&apos;s identity.
          </p>
        </section>

        {problem !== null ? (
          <p className="bt-addhost__error" role="alert">
            {problem}
          </p>
        ) : null}

        {editing ? null : (
          <details
            className="bt-addhost__ai"
            open={aiOpen}
            onToggle={(event) => setAiOpen(event.currentTarget.open)}
          >
            <summary>Not sure what to fill in? Ask an AI</summary>
            <ol className="bt-addhost__steps">
              <li>
                Copy this request into Claude, ChatGPT or another assistant, and
                describe your server at the end.{" "}
                <button
                  type="button"
                  className="bt-button"
                  onClick={copyRequest}
                >
                  Copy request
                </button>
                <textarea
                  ref={requestRef}
                  className="bt-addhost__textarea"
                  readOnly
                  rows={5}
                  value={AI_REQUEST}
                />
              </li>
              <li>
                Paste its answer here. belayterm fills in the boxes above, and
                you check them before adding.
                <textarea
                  className="bt-addhost__textarea"
                  data-field="pasted"
                  rows={6}
                  spellCheck={false}
                  value={pasted}
                  placeholder={
                    "Host my-server\n    HostName 10.0.0.42\n    User ubuntu"
                  }
                  onChange={(event) => setPasted(event.currentTarget.value)}
                />
                <button
                  type="button"
                  className="bt-button"
                  disabled={pasted.trim() === ""}
                  onClick={fillFromPaste}
                >
                  Fill in from this
                </button>
                {pasteProblem !== null ? (
                  <span className="bt-addhost__error" role="alert">
                    {pasteProblem}
                  </span>
                ) : null}
              </li>
            </ol>
          </details>
        )}
      </div>
    </Dialog>
  );
}
