# PORT-02 Electron capture context observation

## Scope

`apps/desktop/src/main/browser-capture-context.ts` is a main-process building
block. It is not connected to an IPC endpoint, a browser capture, migration,
restore, or a fence. A future caller must supply the actual Electron IPC event
and the main process's own editor window; neither may come from a renderer
request. It does not accept a claimed profile, origin, capture, provider, or
content. An observed context is **not** an attestation of capture bytes.

For the packaged editor only, the helper checks the sending `WebContents`, its
main frame and packaged origin, Electron's actual default `Session`, and the
canonical paths returned by Electron for `userData`, `sessionData` and that
session's on-disk storage. All three directories must agree and expose usable
directory device/inode information. The filesystem path and identifiers remain
private to the main process. Errors return a fixed `unsupported` result without
exception text. Development origins and alternate or in-memory sessions are
unsupported. This deliberately conservative check may also refuse a valid
configuration or filesystem where the required facts cannot be established.

An observation is an empty opaque object whose identity exists only in the
current main-process module. A serialized or cloned object is not a handle.
The handle is revoked on any frame navigation, renderer loss, destruction,
window closure, explicit close, or replacement by a new observation for that
`WebContents`. Rechecking also verifies that the frame, session and profile
directory still match. The result always says `capture: unverified`,
`persistentIdentity: unsupported`, `backup: false`, and
`migrationEligible: false`. No handle or profile identifier is persisted.

This is a point-in-time process-local context observation, not an atomic
filesystem or browser snapshot. It cannot detect all transient replacement or
ABA changes between checks, defeat an adversarial local process, establish the
integrity of an allowed renderer's code, authenticate a capture the renderer
supplies, or prove store enumeration completeness or writer exclusion. A
copied, restored, moved or recreated profile is not a proven identity across
restart. The directory identity check is only a conservative local recheck.

## Electron API basis

The pinned desktop dependency is Electron **44.3.0**. Its versioned API
documentation describes the [IPC sender and nullable sender frame](https://github.com/electron/electron/blob/v44.3.0/docs/api/structures/ipc-main-invoke-event.md),
[session selection and `getStoragePath`](https://github.com/electron/electron/blob/v44.3.0/docs/api/session.md),
and [`userData` and `sessionData`](https://github.com/electron/electron/blob/v44.3.0/docs/api/app.md).
The shipped main window uses the default session and the packaged
`joy-media-app://renderer` origin. The existing preload bridge exposes
renderer-supplied request data; it is not itself proof that a supplied capture
came from that renderer's actual storage.

## Disposable Windows evidence

The new Electron fixture starts the pinned executable with a fresh, explicitly
selected `--user-data-dir`, synthetic `APPDATA`, `LOCALAPPDATA`, `USERPROFILE`,
`HOME` and temporary directories, a minimal Windows environment, a hidden
window, and an in-memory custom-protocol page. It does not start the JOY app or
open an installed JOY profile. It compiles the actual helper from the worktree
into the disposable fixture and invokes it with real Electron IPC events.

The fixture verifies acceptance of the expected main frame and default session;
rejection of another window, a same-origin subframe capable of sending IPC, an
alternate session, changed `sessionData`, another origin, and cloned handles;
and revocation on navigation and explicit close. The subframe test deliberately
enables subframe preload support in its synthetic window to exercise the hostile
sender case. A forged renderer claim is ignored and its result still says the
capture is unverified. No path, fake private claim, or capture data appears in
the result.

Three fresh Electron processes seeded and reopened one disposable profile and
opened a second one. The synthetic localStorage and OPFS entries survived the
first profile's restart and were absent from the second. This demonstrates the
test setup's separation; it does **not** verify a persistent profile identity or
prove that any caller-supplied capture came from those stores. The automated
Electron fixture currently runs only on Windows and checks Electron 44.3.0.

On 2026-12-02, with worktree HEAD `edd828fe2937fdf057e7550ec12340f440912658`
and the existing uncommitted PORT-02 changes preserved, focused Vitest runs
passed 39 Desktop tests across five files, 58 browser-source tests across four
files, and one editor recovery test. The Desktop run includes the three-process
Electron fixture. ESLint passed on the four new source/test files, Prettier
passed on those files and this document, and `pnpm --pm-on-fail=ignore
typecheck` passed. These results are not acceptance of PORT-02 as a whole.

SHA-256 hashes of the tested new files, in `apps/desktop/src/main/`:

| File                                           | SHA-256                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------ |
| `browser-capture-context.ts`                   | `8b5445377f39082e443eebca1ddf0cf31240c1e4c10a01cd377ba56fde1581d8` |
| `browser-capture-context.test.ts`              | `6dd82efc0789c40895df0fe8c75230655ce875774d5b6be51dc9eca1c80e96e8` |
| `browser-capture-context-electron.test.ts`     | `efa6d8616064d415da4cf4be64ce53622d994fb53cea467b9d10e730ef77dbd5` |
| `browser-capture-context-electron.fixture.cjs` | `9f81275f517de58962714ad77e45a6d59dfe636b9a4f9a56aca3958a4e47d4a2` |

## Remaining blocker

An end-to-end binding still needs a trusted capture mechanism which obtains the
real storage capabilities itself and associates its actual output with a live
main-process context. A renderer-supplied origin, profile label, capture, hash,
or this context handle cannot establish that link. Persistent opaque identity
would additionally need a proven custody, clone, restore and rollback model.
IndexedDB, native media, other stores, atomicity and released-writer exclusion
remain open. No comparison result or observation authorizes migration.

The owner's ordering remains mandatory: create and verify a SQLite/WAL backup
**before** installing a durable SQLite fence, then revalidate the fenced source
against that backup and safely abort on a mismatch. These tests install no
fence, and the existing migration and restore guards were not changed.
