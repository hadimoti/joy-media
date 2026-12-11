# PORT-02: Windows Electron old-writer experiment

This is an isolated investigation, not a migration implementation or approval.
No installed JOY app, real profile, project, media, or credential was opened. The
current migration and restore guards remain in place. A verified backup must
still precede any durable fence.

## What was checked in the released and current apps

The public [v1.1.2 release](https://github.com/hadimoti/joy-media/releases/tag/v1.1.2)
points to source commit `2f8a793f6fc8e5b49c1b0a71c34aa61b4361665f`. Its portable
ZIP was downloaded and read as an archive, never executed. Its SHA-256 was
`ff4a34dae07fc2ef9b814930bf98e74a36c9acde6c7052b9117eace4014f9801`, matching
the release record. The shipped `resources/app/package.json` identifies
`@joy-media/desktop` v1.1.2 and `dist/main/electron-entry.js`. The compiled
entrypoint calls `requestSingleInstanceLock()` at line 184, quits on failure,
and opens the desktop database only in the success branch. Shipped `window.js`
defines the packaged origin `joy-media-app://renderer`.
[released-v1.1.2-inspection.json](released-v1.1.2-inspection.json) contains
the archive and inner-file hashes and the relevant compiled excerpts.

The current candidate's desktop package is `@joy-media/desktop` v1.1.4. Its
normal [entrypoint](../../../apps/desktop/src/main/electron-entry.ts) also
requests the lock before opening the database, and its
[window definition](../../../apps/desktop/src/main/window.ts) uses the same
packaged origin. The current and release packaging scripts name the Windows
executable `joy-media.exe`. The current entrypoint has a separate headless
render branch before the normal lock; that branch sets a work-directory
browser profile and was not exercised here. The packaging plan's app ID is
not evidence that a Windows AppUserModelID was set at runtime.

## Conditions

The two recorded runs used Windows `10.0.26300`, Node `v24.22.3`, and the
candidate's Electron `44.3.0` / Chromium `152.0.7977.78` runtime. The unmodified input `electron.exe`
SHA-256 was `e048632e03fabc96de5e10afbebc0aa31f4e1674155ea3d270597fe7523f9d80`;
each copied executable was checked against it. The runner created two separate
runtime directories and synthetic `resources/app` packages, removed
`default_app.asar` from the copies, and verified `app.isPackaged === true`.
The executables were named either `joy-media.exe` in both directories or
`new-writer.exe` and `joy-media.exe` in separate directories. They are
unmodified Electron binaries, not the released JOY binary.

Each case had a fresh temporary profile. Both processes were explicitly given
the same profile using `--user-data-dir`, `app.setPath('userData', ...)` and
`app.setPath('sessionData', ...)`; the harness checked both paths and the
default session's storage path. The browser window was hidden and loaded only
a synthetic page handled at `joy-media-app://renderer/index.html`. The harness
checked the renderer origin and used synthetic localStorage keys and values.
Home, AppData, LocalAppData and temporary paths for the child processes also
pointed inside the disposable root. Child environments were allowlisted and the
fixture blocks other browser requests.

The `joy-package-identity-*` cases used synthetic manifests with the released
and current package name and respective versions, without an explicit
AppUserModelID. Other cases used matching or distinct synthetic package names
and explicitly set matching or distinct synthetic AppUserModelIDs. All test
apps execute the same small synthetic entrypoint, not JOY's entrypoint.

## Observations from both final runs

Each final run completed 11 cases plus a separate-profile control. The two
records are [run 1](windows-packaged-final-1.json) and
[run 2](windows-packaged-final-2.json); paths in them are redacted to `<TEMP>`.

| Conditions                                            | Observed in each run                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Both processes requested the lock, same profile       | The first acquired it and the second returned `false` in all seven identity/name/order cases. This includes both launch orders with the JOY package name and `joy-media.exe`, distinct executable directories, different executable names, and different synthetic names/AppUserModelIDs.                                                                             |
| First process released its lock while still running   | A second process acquired the lock and both opened the same declared profile and origin. This was observed with matching and different executable names.                                                                                                                                                                                                              |
| Second process skipped requesting the lock            | Both processes opened the same declared profile and origin while the first retained its lock. This is an intentionally noncooperating synthetic control, not the released entrypoint.                                                                                                                                                                                 |
| Both processes were alive on the same profile         | The second did not see the first's seed; each saw its own writes but not the other's. In the recorded close order, the second's concurrent write was absent on a later reopen. In the case where the first exited while the second remained alive, a further write by the second was also absent on reopen. The reason for these divergent views was not established. |
| Current process exited; legacy synthetic app reopened | The legacy app acquired the lock, wrote a synthetic value, exited, and a subsequent current-app launch read that value. This occurred in all 11 cases.                                                                                                                                                                                                                |
| Same executable name, different profiles              | Both acquired locks and ran at once; a marker written in one profile was absent from the other.                                                                                                                                                                                                                                                                       |

These observations establish temporary exclusion for the tested cooperating
processes, not a durable ban on the old writer. Once the new process exits,
the legacy synthetic process can reopen and write. A process that does not
participate in the lock, or one running after lock release, can still access
the origin, and concurrent localStorage observations in this experiment were
not coherent. The latest [Electron app documentation](https://www.electronjs.org/docs/latest/api/app/)
describes the Windows singleton in terms of userData and executable name; the
pinned runtime also refused the second lock with different names in these
specific tests. Do not generalize that discrepancy to every Electron or
Windows version.

## Reproduce and verify

From the candidate root on Windows, with the pinned Electron distribution
already present under `apps/desktop/node_modules/electron/dist`:

```powershell
node docs/qa/port-02-electron-exclusion/run.cjs --packaged > run.json
node docs/qa/port-02-electron-exclusion/verify-evidence.cjs
```

The first command makes a new OS temporary directory, copies the pinned runtime,
checks its hashes, runs only synthetic apps, records observations as JSON on
stdout, and removes the verified temporary root after its own child processes
exit. It never accepts a profile path from the caller. It fails closed if the
runtime hash, profile, origin, or launch mode does not match. Omit `--packaged`
to explore Electron's development-style app loading. The second command checks
the two recorded final runs, their harness hashes, and the specific observations
above; it is not a general guarantee that another machine will behave the same.

## Remaining gaps

- The actual released JOY binary was inspected but not launched; its Windows
  executable metadata differs from the unmodified Electron copies used here.
  The current candidate's real packaged executable was not built or launched.
- Actual default profile resolution, upgrades and installs, cross-user/session
  behavior, crashes, filesystem aliases, and other Electron/Windows versions
  were not tested. Each tested pair was forced to the same temporary profile.
- IndexedDB, OPFS, native SQLite/media writers, source enumeration, backup
  consistency, atomic cutover, recovery, and restoration were not tested.
  The harness does not prove a safe migration or enable one.
