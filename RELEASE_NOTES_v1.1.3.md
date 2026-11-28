# JOY Media v1.1.3

JOY Media v1.1.3 extends the Windows editor with a model-free terminal workflow for saved projects, an explicit MP4 encode route, and project-scoped Joy Code sessions. Core editing works locally without a JOY account. [Windows x64 downloads](https://github.com/hadimoti/joy-media/releases/tag/v1.1.3) · [Windows and terminal guide](docs/USER-GUIDE-v1.1.3.md)

## Desktop editing

- **Projects and interchange.** Open a saved CLI project by ID in the Projects Library. Rename, duplicate, trash, and restore saved projects. Editable `.joyproject.json` packages can include verified originals and identify omitted media on import.
- **Monitor and Timeline.** Step an eligible layer forward or backward within its track, work with Monitor guides by keyboard, and save track Solo with the project. Audio library cards support audition before placement. Supported clips can detach audio.
- **Source recovery.** The Asset Library reports unavailable originals and offers **Retry**. Relink restores a known original from matching bytes. For supported placements, a separately imported same-kind file can be reviewed as a replacement.
- **Captions and speech.** Long transcriptions are split into more readable cues using the available timings. Persian cue formatting preserves half-spaces. Eligible library reference audio can be imported into the project from the speech panel, followed by fresh consent.

## Command line and interactive Studio

- **Saved projects.** `project create --native`, `project list --native`, and `project open` work with saved Desktop projects. The `project package` commands pack, inspect, and review an import. Legacy `project export` and `project import` still exchange JSON snapshots.
- **Reviewed edits.** `edit prepare` binds an operation to an exact saved revision. `edit apply` requires explicit approval. `edit undo` can restore the prior state while the applied revision is still current. An exact replay of a committed request can return its saved receipt without applying the edit again.
- **Design and timing.** Registered operations cover title templates and text, supported transforms and crop, root visual keyframes, clip and track edits, an adjacent root-track dissolve, and caption cue editing. SRT and WebVTT import and export are available.
- **Appearance.** Reviewed edits cover supported clip and object effect stacks, their numeric keys, clip and output Color controls, and eligible root adjustment layers. Custom LUT authoring checks the original file and its identity. Gaussian blur uses a shared parameter and pass definition across the Pixi, CPU, and FFmpeg paths.
- **Profile preferences.** For an explicitly selected Desktop profile, read or review timeline snapping, Monitor view and preview preferences, guides, workspace presets, and shipped first-party plugin enablement. Profile changes use their own revision and Undo. Reload Desktop to restore the selected preset and its saved layout.
- **Terminal Studio.** Use a real terminal to browse a saved project, prepare and review supported edits, apply or discard them, Undo the last eligible edit, inspect frames, and encode. An explicit Desktop profile opens Studio's profile controls.
- **Delivery and scripting.** `render` and `render plan` still write a manifest with no media. `render encode` in the full Windows package produces and fully decodes a supported H.264/AAC MP4 before publication. `job` tracks local delivery and supports cancellation before publication. `verify export` independently decodes an existing MP4. Supported script routes offer versioned JSON and NDJSON through `--format`.

## Joy Code

- Use **New session**, **Rename**, **Archive**, and **Restore** within a project. Drafts and activity are scoped to the selected project session, and **Support info** can export a redacted report.
- Review the target and change before approving a supported native edit. JOY checks the saved revision and current permissions. **Stop** can cancel a pending proposal. A dispatched save may already have settled, so check the saved project or receipt before trying it again.
- Local-only and observation controls govern provider use and sharing. Optional provider requests use your configured account and its quotas. Desktop and CLI provider slots and credentials are set up separately.

## Capabilities and limits

| Area                        | Supported route                                                                          | Scope and limits                                                                                                                                                                                                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Saved projects and packages | Desktop and native CLI                                                                   | Packages can omit missing, unsupported, or oversized media. Review the omissions. Package import creates a new project identity on the CLI. Replacing an existing project through package import is unavailable.                                                                         |
| Source files                | `assets import`, `inspect`, `relink`, and reviewed media replacement                     | CLI import accepts PCM WAV, supported static PNG, and fully decodable H.264 MP4 within format limits. Relink requires matching original bytes. Replacement covers supported media placements. Opaque graph references, LUTs, and historical artifacts can still need separate attention. |
| Editing and appearance      | Desktop, registered CLI edit operations, and supported Studio actions                    | Eligibility depends on the target, track locks, keys, and backend. CLI commands expose the semantic edits listed in operation discovery. Check an individual effect's catalog entry for its supported target and backend, then validate the intended output.                             |
| Graph and 3D                | Saved topology inspection, supported compatible-port connections, and saved camera edits | Bundled workflow inspection carries no execution. Opaque graph execution and offscreen 3D MP4 are unavailable. A camera edit does not regenerate image-backed layers.                                                                                                                    |
| Headless MP4                | Installed or fully extracted Windows x64 package with local H.264/AAC support            | Supported programs run up to 600 seconds, with even canvas dimensions and at most 2,073,600 canvas pixels. Missing required media or unverified custom LUTs can block delivery. WebM and ProRes remain plan presets.                                                                     |
| Profile and plugins         | `settings`, `guide`, `workspace`, `plugin`, and `profile` with `--desktop-profile`       | Only allowlisted preferences and the shipped first-party Demo Panel are exposed. Safe mode and existing grants can return a typed denial. Arbitrary plugin install, execution, and grant changes are unavailable.                                                                        |
| Local speech                | Desktop Captions and `worker speech` or `studio speech`                                  | Requires configured local Python, dependencies, and model files. Synthesis requires consent and rights to any reference voice. The v1.1.3 Chatterbox Persian Expressive route requires `--purpose personal-noncommercial`. Model files have their own version-specific licenses.         |
| Optional AI                 | Joy Code and configured provider routes                                                  | Availability, account access, quota, and charges depend on the provider. Local editing, Studio, and supported MP4 delivery need no provider or model.                                                                                                                                    |

[CLI machine interface](docs/architecture/cli-machine-v1.md) · [Edit operation descriptors](packages/agent-tools/src/editor-operation-descriptor.ts) · [Persian model and attribution](https://huggingface.co/ramin-mahmoodi/Chatterbox-Persian-Expressive)

## Download and verification

Use the Windows x64 release page for the unsigned `joy-media-setup.exe`, the portable ZIP, and `SHA256SUMS.txt`. Windows may warn about the unsigned publisher or block the EXE under local policy. The archive's PowerShell helper may also be refused by the existing execution policy. Use the native setup EXE for installation where policy permits. [Windows downloads](https://github.com/hadimoti/joy-media/releases/tag/v1.1.3) · [Download checks](docs/USER-GUIDE-v1.1.3.md#install-and-check-the-download)

Use the release-attached `joy-media-release-manifest.json` and its matching attended verification receipts as the authority for the packaged artifacts and the workflows checked on them.
