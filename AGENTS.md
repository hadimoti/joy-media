# JOY Media — Agent Engineering & Eval Guide

This file codifies the verified invariants, Windows-safe command recipes, and regression eval workflow derived from JOY Media's git history, bug ledgers, and Antigravity session transcripts. Follow these rules on every change. No Claude Code or paid external APIs are required to run verification.

## 1. Command Recipes (Windows PowerShell 5.1 & Cross-Platform)

- **Run the offline agent eval harness (required before PR/commit):**
  - `pnpm eval:agent` (alias for `node tooling/agent-evals/run-evals.mjs`)
  - `pnpm test:evals` (alias for `node --test tooling/agent-evals/eval-harness.test.mjs`)
  - Write tamper-evident `JOY-Local-DevKit` evidence: `node tooling/agent-evals/run-evals.mjs --evidence-dir <dir>`
- **Run scoped Vitest tests correctly:**
  - Use `pnpm exec vitest run <path/to/file.test.ts>`.
  - Do **not** use `pnpm test -- <pattern>` or quoted `pnpm --filter ... test` invocations (causes `[ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL]`).
- **Windows PowerShell 5.1 shell hygiene:**
  - Never use `&&` or `||` command chaining in PowerShell 5.1; use `;` and inspect `$LASTEXITCODE`.
  - Never assume `python` is on `PATH`; probe `Get-Command py, python3, python -ErrorAction SilentlyContinue` or prefer Node (`node`).
  - Set UTF-8 output (`[Console]::OutputEncoding = [Text.UTF8Encoding]::new()` / `PYTHONUTF8=1`) when printing Persian or Unicode text.
  - Normalize `\r\n` to `\n` before hashing or line-anchoring text files.
  - Always verify working directory (`git rev-parse --show-toplevel`) or pass `git -C <repo>` inside worktrees to avoid `fatal: not a git repository: (NULL)`.
- **Full verification gate:** `pnpm check` (`typecheck`, `lint`, `format:check`, `test`).

## 2. Editor Bundle Ceiling (`640 KiB`) & Browser Isolation

- `apps/editor-web/vite.config.ts` enforces `CHUNK_BUDGET_KIB = 640` (`655,360` bytes) per emitted chunk via `bundlePolicy()`. Keep `editor-*.js` well below `640 KiB` (split heavy leaves into one-way `editorChunk()` groups).
- **Zero eager `pixi.js` import** from the editor entry (`apps/editor-web/src/main.tsx`, `apps/editor-web/src/App.tsx`); Pixi must load lazily.
- **Zero `node:` imports** in browser production source under `apps/editor-web/src/` (prevents Node crypto/fs leakage into Vite bundles).
- Keep chunk boundaries strictly one-way (`joy-render-contract`, `joy-presence`, `joy-timeline`, `joy-platform`) to avoid circular-chunk Temporal Dead Zone (TDZ) crashes at startup.

## 3. Persian RTL Layout, Scrollbars, Ellipsis & Typography Floor

- **Typography floor (`T-D09`, `apps/editor-web/src/type-floor.test.ts`):** Every readable CSS `font-size` must be `>= 12px` (`0.75rem`). `11px` is permitted **only** on `text-transform: uppercase` labels. Never introduce `0.6875rem` or `0.74rem` on readable text.
- **Flex-container ellipsis clipping (`BUG-v124-04`):** Never put `text-overflow: ellipsis` directly on a `display: flex` or `display: inline-flex` container without wrapping the truncated text in an inner child with `min-width: 0; overflow: hidden; text-overflow: ellipsis`.
- **Scrollable panel scrollbar dead-gap (`BUG-v124-05`):** Avoid outer padding on `.joy-panel-root` when it wraps full-bleed scrollable bodies (`.joy-panel-body`, `.joy-code-messages`), or cancel it with negative inline/block margins so scrollbars sit flush at the panel edge.
- **RTL logical properties:** Inside `[dir="rtl"]` or `:dir(rtl)` rules, use logical CSS properties (`inset-inline-start`, `inset-inline-end`, `margin-inline-*`, `padding-inline-*`) instead of physical `left:`/`right:` properties.
- **Persian ZWNJ & offline fonts:** Preserve literal `U+200C` (Zero-Width Non-Joiner) in Persian strings (`packages/renderer-pixi/src/text-direction.ts`) and keep bundled offline OFL-1.1 fonts (`Vazirmatn Variable`, `Noto Sans Arabic`, `Noto Naskh Arabic`).

## 4. Three-Way CAS (`expectedRevision`) & Idempotency Parity

- Every mutating surface — Live MCP (`apps/desktop/src/main/acp/joy-live-mcp-bridge.ts`), Stdio MCP (`apps/cli/src/mcp/stdio-mcp-host.ts`), and CLI (`apps/cli/src/commands/edit-cmd.ts`) — must enforce:
  - Compare-and-swap `expectedRevision`, failing closed with `REVISION_CONFLICT` / `StaleProjectHeadError` carrying `{ expectedRevision, actualRevision }`.
  - `idempotencyKey` replay & conflict tracking (`mcp_operation_receipts`, failing with `IDEMPOTENCY_CONFLICT` when reused with different arguments).

## 5. Electron UI Settle, Focus Return & Parallel Agent Tool State

- **React 19 `event.currentTarget`:** Capture DOM values from `event.currentTarget` **before** entering a state updater callback (`setState((prev) => ...)`), because `currentTarget` is nullified asynchronously.
- **Focus return & UI settle:** Restore focus cleanly when dismissing modals/popups (`Escape`) and await autosync/settle before reloading or asserting UI state.
- **Accessible scroll containers (`BUG-v124-10`):** Give scrollable regions (`overflow-y: auto|scroll`, `role="log"`, `role="region"`) explicit accessible names (`aria-label` or `aria-labelledby`) to avoid Windows UIA `AMBIGUOUS_TARGET`.
- **Parallel tool-call tracking (`BUG-v124-03`):** Track concurrent in-flight agent tools in a `Map` keyed by `callId` — never a single scalar `currentActiveTool` variable that drops long-running tools when a faster sibling completes.

## 6. Windows IPC, Process Lifecycle & ACP Launch Policy

- **Windows parent lifeline (`BUG-v124-01`):** Never pass `--joy-media-parent-pipe` unconditionally on `win32` (GUI Electron stdin emits immediate EOF, stopping the offscreen renderer); use `--joy-media-parent-socket` on Windows (`apps/desktop/src/main/headless-render.ts`).
- **Argv safety:** Never pass untrusted arguments through `cmd.exe` or `shell: true`; use `execFile`/`spawn` with explicit argv arrays and `shell: false`.
- **ACP auto-approve parity (`BUG-v124-02`):** Keep CLI adapter approval/sandbox flags consistent across supported ACP CLIs under Auto Approve and reap child process trees cleanly on shutdown.

## 7. `openfilm-0.1` Stateless `f(t)` Scenes & Offline Loopback CSP

- `openfilm-0.1` scene runtimes must remain pure deterministic functions of time `f(t)`: **zero** live `AudioContext` / `webkitAudioContext` / `OfflineAudioContext`, **zero** `Date.now()` / `performance.now()` / `Math.random()`.
- Preview frame bridges (`packages/html-scene-runtime/src/preview-protocol.ts`) must resolve fallback frame drivers (`window.film.frame`, `window.openfilm`, `window.renderAtTime`, `window.seekTo`) rather than exiting early on a missing `window.film.frame` (`BUG-v124-07`).
- Preserve the strict `127.0.0.1` offline loopback CSP (`OPENFILM_OFFLINE_LOOPBACK_CSP` in `packages/html-scene-runtime/src/csp.ts`: `connect-src 'self' data: blob:`, `object-src 'none'`, zero external origins).

## 8. CI Runner Policy, Version Lockstep & Security/License Firewall

- **CI runner policy (`tooling/release/src/ci-runner-policy.test.ts`):** `ubuntu-latest` is allowed **only** in `.github/workflows/ci.yml` and `.github/workflows/ci-dev.yml`. Never use `windows-*` or `macos-*` hosted runners. All release/acceptance jobs must target the declared self-hosted Docker tuples.
- **Self-hosted runner contract (`tooling/release/src/ci-runner-contract.test.ts`):** Pin base images and binaries in `ops/self-hosted/linux-runner/Dockerfile` to full 64-hex SHA-256 digests and run as non-root `joyci`.
- **Version lockstep (`tooling/release/src/version-sources.test.ts`):** Update all version sources together (`apps/desktop/package.json`, `apps/cli/package.json`, `apps/site/package.json`, `apps/cli/src/version.ts` `CLI_VERSION`, `packages/agent-tools/src/mcp-server.ts` `JOY_MCP_HOST_VERSION`, `apps/desktop/installer/Setup.cs` `ProductVersion`, `apps/desktop/installer/build-installer.ps1`, and `expectedVersion` in `version-sources.test.ts` — backing all 9 lockstep assertions).
- **Security & license firewall:** Keep renderer file references opaque (`OpaqueFileRef`, no raw host paths over IPC), maintain MIT/Apache-2.0 notices, never introduce AGPL/GPL packages (e.g., `Essentia.js`), and never commit `.codegraph/` into Git.

## 9. Test & Eval Hygiene (`JOY-Local-DevKit` Aligned)

- `vitest.config.ts` must explicitly exclude `**/dist-types/**` so compiled `.test.js` files never leak into Vitest runs and trigger broken `.css` imports.
- Never write test outputs to hardcoded `C:/jgp` or host-specific scratch directories; use `mkdtempSync(join(tmpdir(), ...))` or `JOY_MEDIA_TEST_FIXTURE_ROOT`.
- Anti-false-success rule (`JOY-Local-DevKit` A10/A15/A19/A20): every eval check must execute `> 0` real assertions (`skipped === 0`), and every regression validator must prove both **negative-fixture failure** (exact expected `ruleId`) and **positive-fixture pass**.
- When adding a new eval case from a bug or transcript failure, follow `.agent/skills/joy-media-agent-evals/SKILL.md`.
