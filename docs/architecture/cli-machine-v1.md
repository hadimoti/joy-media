# JOY Media CLI machine interface v1

Use `joy-media --help --format json` to discover the versioned routes. Use
`--format json` for one UTF-8 document or `--format ndjson` for one record per
line. `--non-interactive` selects JSON by default. Existing calls with only
`--json` retain their command-specific output and exit codes.
Options including `--expected-revision`, `--dry-run`, and `--input` also
select the versioned interface, even alongside `--json`. Pass `--format`
explicitly to choose JSON or NDJSON.

Each response includes `schemaVersion`, `requestId`, and `command`. Pass
`--request-id` to correlate a request with your own logs. JOY generates an ID
when omitted. An NDJSON response starts with `started`, may emit `progress` and
`approval_required`, and normally ends with one `completed`, `failed`, or
`cancelled` record. If the process or output stream ends prematurely, the
terminal record, or even the entire response, can be missing. A `started`
record alone does not establish whether a mutation occurred. Sequence starts
at 1 and increases by 1 per emitted record. Progress
can be coalesced when the consumer is slow. The terminal record contains the
result or a safe error, matching the JSON response. Consumers may ignore new
fields. Approval refusals without a supported review command go directly to a
terminal `failed` record with `APPROVAL_REQUIRED`. A first interrupt during
terminal output preserves the settled result and lets its record drain. A
second interrupt forces process exit.
Read the [v1 response schema](../../apps/cli/src/cli-machine-v1.schema.json) in
the repository or run `joy-media schema --format json` and use `result`.
Use `capabilities list --format json` to discover registered operations and
local delivery routes. Use `capabilities show <capability-id> --format json`
for its scope and exact argument schema where one is registered.

Read bundled editor resources with `catalog list` or `catalog list fonts`.
Use `catalog show fonts "Vazirmatn Variable" --format json` for font script
coverage, licensing and source. The same catalog serves caption templates,
motion presets and Looks. Each entry identifies the Desktop action.

| Exit status | Meaning                                                         |
| ----------- | --------------------------------------------------------------- |
| 0           | Command completed                                               |
| 1           | Command failed, a precondition changed, or approval is required |
| 2           | Invalid invocation or a route outside the versioned interface   |
| 130         | SIGINT interrupted the request                                  |
| 143         | SIGTERM interrupted the request                                 |

Stdout is reserved for the contract. `--diagnostics` emits a correlation ID
and safe failure code on stderr. Machine errors carry a stable code, a safe
message, retryability, and remediation. `STALE_REVISION` includes
`currentRevision` when available. `APPROVAL_REQUIRED` supplies the review
command. Requested successful results can contain local paths and text.

Before starting a versioned folder or `--native` `project create`, choose and
retain exactly one unique, nonempty, well-formed Unicode `--idempotency-key` of
at most 256 characters. Missing, repeated, blank, or invalid keys are refused
before creation. `--request-id` is a correlation ID and is not a recovery key.
Do not use `--project` with versioned create. Legacy human output and `--json`
alone retain their existing behavior, except that folder create also rejects
keys containing unpaired Unicode surrogates to prevent identity collisions.

Keep the key and the complete invocation independently of stdout, including
the storage mode, title, dimensions, frame rate, duration, database and folder
root. Prefer explicit paths so changes to defaults do not redirect recovery.
Folder creation with `--sqlite-path` requires `--projects-root`; `--native`
creation cannot be combined with `--projects-root`. Treat the
key as private and never use credentials as keys.

The project ID can be recovered from that key without a response. Hash the
UTF-8 bytes of `joy-cli-folder-create-v1` for a folder create, or
`joy-cli-native-create-v1` for a native create, followed by one zero byte and
the UTF-8 bytes of the exact key. Prefix the first 32 lowercase hexadecimal
characters of the SHA-256 digest with `project-`. Do not trim or normalize the
key. A missing project in a catalog does not prove that an interrupted folder
create left no pending intent or partial folder.

If a terminal response is missing, creation may have completed. After the
original process has stopped, inspect the original catalog and project before
deciding whether to repeat the exact request with the same key and settings. A
replay can return the original creation receipt; its revision is the creation
revision, not necessarily the project's current revision. A native replay does
not reconstruct the original track list; read the project for its current
state. Within the same storage mode and catalog, once an identity is reserved
or committed, reusing its key with different creation settings is refused.
Avoid simultaneous requests with the same key; a competing in-flight native
create can report a conflict even when the settings match.
Folder creation can also report `PROJECT_CREATE_CONFLICT` when its derived
project identity is already occupied by a legacy project or migration intent.
Some interrupted folder states require manual recovery and are not recreated
automatically. The CLI never automatically retries. A reported
`PROJECT_CREATE_OUTCOME_UNKNOWN` may include `error.requestKey` and the
matching `projectId`; if cancellation is reported during that failure, the
cancellation record retains those details.

For example, create a saved Desktop project with
`joy-media project create "Demo" --native --idempotency-key CREATE_KEY --format json`
and take `result.projectId` and `result.revision` from the response. Supply the
exact ID to every saved-project edit. Use `JOY_MEDIA_HOME` to isolate CLI data,
or use `--sqlite-path` to select the project database (with `--projects-root`
for folder creation).

```text
joy-media edit prepare text.insertTemplate clean-title "Opening" --start 0.2 --duration 1 --project PROJECT --expected-revision REVISION --format json
joy-media edit apply --input "reviewed plan.json" --project PROJECT --dry-run --format json
joy-media edit apply --input "reviewed plan.json" --project PROJECT --expected-revision REVISION --apply --format ndjson
joy-media edit undo --input "reviewed plan.json" --project PROJECT --expected-revision APPLIED_REVISION --apply --format json
```

Save the prepare response or its `result` as the reviewed plan. `--input -`
reads one bounded UTF-8 plan from a redirected pipe. A UTF-8 BOM is accepted.
The producer must close its pipe within 30 seconds. Input cannot exceed 10
KiB. On redirected input and enabled render or verification routes, use
`--timeout-ms` from 1 to 300,000 to bound the local request. A deadline before
publication returns `REQUEST_TIMEOUT`. The project and operation digest must match the reviewed plan. Dry run
checks a proposed apply without saving a revision. An apply or undo requires
`--apply`. If a caller loses the response, the original approved plan
and revision may be resubmitted for the exact receipt.

`render plan` writes a manifest and reports `mediaProduced: false`.
`render encode --project PROJECT --output "output.mp4" --idempotency-key KEY`
encodes, fully decodes, and publishes an MP4 from the installed or portable
Windows package. It uses the exact saved project revision and refuses to
overwrite a file without `--replace`.

Use `monitor frame --project PROJECT --start 1.25 --output "preview.png" --format json`
to read a single native frame with the Windows package. Supply
`--expected-revision` to pin the project read. Capture uses seconds from the
root composition, emits decoded PNG dimensions and SHA-256, and refuses to
replace an existing output file.

Run `joy-media verify export "output.mp4" --format json` to independently
decode that file and obtain its SHA-256 and video and audio stream data.
Each video track's `width` and `height` come from track metadata; the optional
`firstDecodedFrame` dimensions come from the first decoded frame's display
size. They do not establish the dimensions of every frame, pixel correctness,
transparency, or the presence of an alpha channel.

Use `timeline query` and `track list` with an explicit saved project ID.
Pass `--limit 1..200` and reuse the returned `nextCursor` as `--cursor`.
Cursors bind to the same filters and saved revision. If the project changes,
restart from the first page. Timeline windows use `--start` and `--end` in
seconds. Returned time values are integer microseconds.

The Windows shims use the bundled Node.js console runtime. Encoding and
verification start the packaged Electron renderer in the background. The
release manifest records the console runtime version and SHA-256. Its
complete Node.js license is included as `bin/NODE-LICENSE.txt`.

Export one saved caption clip with
`caption export --project PROJECT --clip CLIP --output "captions.srt" --format json`.
Use a `.vtt` extension for WebVTT. The file uses the Desktop caption formatter
and clip-relative cue times. Supply `--expected-revision` to pin the saved
project read. The command preserves project state, refuses an existing file
and returns the exact exported byte count and SHA-256.

Use `assets inspect <asset-id> --project <catalog-id> --format json` to check
a saved asset's bound native original. The result includes the saved revision
and reports `verified`, `missing`, `changed`, `unregistered`, `unavailable`
or `not-file-backed`. This check reads the same native original location as
the packaged renderer and leaves the project unchanged.

Use `assets import <file.wav|file.png|file.mp4> --project <catalog-id> --format json`
for PCM WAV, supported static PNG or bounded H.264 MP4. PNG accepts non-interlaced
8-bit RGB and RGBA within the 32 MiB file and 64 MiB decoded scanline limits.
MP4 validation fully decodes the video using the bundled Windows decoder.

Use `assets relink <content-id> <file.wav|file.png|file.mp4> --project <catalog-id> --format json`
to restore a missing original from matching bytes. Relink preserves the saved
asset ID, display name and project revision. A different source digest is
refused.

Use `project list --native --format json` to discover saved Desktop projects
and their current revisions. Its cursor is scoped to the same catalog. The
legacy snapshot listing remains available as `project list`. In an
interactive terminal, `studio` opens the saved-project picker and
`studio --project <catalog-id>` opens a known project directly.

Use `job start --project PROJECT --output FILE.mp4 --idempotency-key KEY`
to queue a verified MP4 from a saved revision in the Windows package.
The command returns a job ID and the exact base revision. The local child
continues after the initiating command exits. Use the same project and
`job show`, `job list`, `job wait` or `job cancel` to inspect or stop it.
A wait reports the saved terminal state separately from the status of the
wait command itself. An exited worker reports `OUTCOME_UNKNOWN` immediately
unless cancellation cleanup was confirmed. Older cancellation records without
that evidence also report an unknown outcome. Older rows without a
worker ID use the stale-heartbeat threshold. Repeating the same start key
reads the tracked job and preserves the original delivery intent.
Cancellation before publication can move the job to `cancelling` or
`cancelled`. Once the verified bytes reach the publication claim, cancellation
returns `publishing` or the settled result. Permanent project deletion can
retry after an active publication settles.

## Desktop profile commands

Open a project in Desktop once to initialize its editor preferences. Pass the
absolute user-data directory with `--desktop-profile` on every profile command.
The default Windows directory is `%APPDATA%\@joy-media\desktop`. Profile commands
use their own revision and reject project, database and provider overrides.

```text
joy-media settings show --desktop-profile DIRECTORY --format json
joy-media guide show --desktop-profile DIRECTORY --format json
joy-media workspace list --desktop-profile DIRECTORY --format json
joy-media plugin list --desktop-profile DIRECTORY --format json
joy-media settings set timelineSnapping true --desktop-profile DIRECTORY --format json
joy-media profile apply "profile-plan.json" --desktop-profile DIRECTORY --apply --format json
joy-media profile undo REQUEST_KEY --desktop-profile DIRECTORY --expected-profile-revision APPLIED_REVISION --apply --format json
```

`settings set` previews an allowlisted preference change. Save its JSON response
or `result` as UTF-8 without a BOM for `profile apply`. For Undo, use the applied
receipt's `requestKey` and `resultingRevision`. Direct apply repeats the reviewed
intent with `--apply`, `--expected-profile-revision` and `--idempotency-key`,
using `baseRevision` and `requestKey` from the preview.

`guide add` and `guide move` take authored frame pixels and require `--frame-extent`.
`workspace restore` selects an existing preset for the next Desktop reload.
`plugin enable` and `plugin disable` cover the shipped first-party Demo Panel
under the existing policy and grants. `joy-media studio --desktop-profile DIRECTORY`
opens profile Studio in an interactive terminal.
