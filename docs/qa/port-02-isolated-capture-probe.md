# PORT-02 isolated-world capture investigation

## Decision

Do not connect this experiment to a production IPC endpoint, migration, restore,
or a durable fence. The existing context observation and browser-source capture
remain guarded building blocks. The experiment obtains bytes by executing code
in a renderer, and the evidence below does not establish their authenticity,
the completeness of all legacy stores, an atomic snapshot, or continuous
writer exclusion. No result is a backup or eligible for migration.

Any future durable fence still requires a SQLite/WAL backup created and verified
**before** the fence, followed by fenced-source revalidation against that backup.
This investigation installs no fence and changes no migration or restore guard.

## Disposable Electron experiment

The Windows-only test starts the pinned Electron executable with a newly created
synthetic profile and scratch environment. It runs an in-memory fixture page,
not the JOY application. The test transpiles the existing context observer and
the existing inventory, capture, and comparison modules without changing their
source. A test-only wrapper evaluates the actual browser capture in isolated
world 1001 after observing an actual IPC event. The handler rechecks the context
before inspecting the result, sends only fixed booleans to the fixture page, and
does not print captured data, paths, or exception text. The IPC claim is ignored.

The probe observed all of the following on synthetic data:

- Exact localStorage UTF-16 code units and OPFS file bytes survived the isolated
  world and main-process transfer. The adapter still reported untrusted,
  completeness unproven, no backup, and migration ineligible.
- An actual different window, same-origin subframe, alternate session, and wrong
  origin were refused. A missing OPFS capability was refused. Navigation was
  started while an isolated-world execution was pending; the context was revoked
  and the handler refused the result. This does not prove cancellation of a
  stalled execution or cover every possible navigation schedule.
- A same-origin page changed synthetic storage during inventory and the adapter
  reported a race. When that page changed and restored the value between reads,
  the adapter returned a capture without detecting the transient writes; it
  remained untrusted and migration ineligible.
- Poisoning the page world's Storage prototype did not change the isolated
  world's observed fixture values. Separately, the test main process deliberately
  executed code in that **same reused isolated world** to poison its Storage
  prototype. A subsequent capture returned the altered synthetic value while
  still reporting a capture. This demonstrates a world-reuse/custody limit; it
  does not show that ordinary page JavaScript can enter that world.
- A comparison against an unmodified in-memory capture flagged an intentionally
  modified file byte. That comparison depends on a retained baseline and does
  not authenticate either capture or detect the transient-write example.

Only fixed outcomes and fixed failure-stage labels are emitted by the fixture;
the returned source values and any exceptions remain private to the fixture
process. Its timeout only bounds the experiment's wait; it is not a production
resource limit, execution cancellation mechanism, or guarantee against a
renderer allocating or stalling before returning data.

## Why production wiring is not justified yet

Electron's isolated world separates JavaScript contexts, but the capture still
runs inside the renderer and accesses live origin storage. The observed IPC
sender, frame, session, profile directory, and navigation lifecycle identify a
context at checked instants; they do not attest an uncompromised renderer,
authenticate returned bytes, or prove a stable persistent profile identity.
Fresh isolated-world custody and its lifecycle would also need proof before
relying on it. The capture does not enumerate IndexedDB or other browser and
native stores and cannot exclude other windows, processes, or released writers.
Its multiple passes and bounded retained data do not provide an atomic snapshot,
and equal results do not rule out transient changes or writes after the last
read. Mutable result buffers and a caller-controlled or jointly forged baseline
also cannot establish integrity by comparison alone.

A production-relevant continuation needs a defensible trusted acquisition and
custody boundary, an inventory of every legacy data source, bounded execution
and cleanup, a consistent verified backup, and writer exclusion or a proven
reconciliation protocol covering the entire cutover and restore handoff. Until
those properties are demonstrated, migration and restore must remain guarded.

Electron documents [context isolation](https://www.electronjs.org/docs/latest/tutorial/context-isolation/),
[`executeJavaScriptInIsolatedWorld`](https://www.electronjs.org/docs/latest/api/web-contents/#contentsexecutejavascriptinisolatedworldworldid-scripts-usergesture),
and [IPC sender validation](https://www.electronjs.org/docs/latest/tutorial/security/#17-validate-the-sender-of-all-ipc-messages).
Those APIs support the context checks tested here; their documentation does not
establish the missing snapshot or byte-authentication guarantees.

## Verification

On 2026-12-02, the focused Desktop and browser-source run executed six test files
and passed 58 tests, including both disposable Electron fixtures. A separate
released-project guard test passed with seven other cases deliberately skipped;
it confirms that migration remains refused without writer exclusion. ESLint
passed on all 39 changed JavaScript/TypeScript source files, the three new files
passed Prettier, and the workspace `pnpm --pm-on-fail=ignore typecheck` passed.

The new probe can be rerun with:

```powershell
pnpm --pm-on-fail=ignore --filter @joy-media/desktop exec vitest run --root ../.. apps/desktop/src/main/browser-capture-isolated-probe.test.ts
```

These checks do not constitute PORT-02 acceptance or demonstrate a complete
backup, authenticated capture, or safe migration.
