---
name: joy-media-agent-evals
description: Run, interpret, and extend the deterministic offline JOY Media agent eval and regression harness (`tooling/agent-evals/`) without Claude Code or external APIs.
---

# JOY Media Agent Evals

Use this skill before opening a PR, after fixing a recurring bug, or when auditing `joy-media` guardrails against historical failure modes.

## Quick Commands (Zero Claude Code / Zero Paid APIs)

Run from the repository root (PowerShell 5.1 safe — use `;` instead of `&&`):

```powershell
pnpm eval:agent
pnpm test:evals
```

Direct CLI flags for `tooling/agent-evals/run-evals.mjs`:

- `--repo-root <dir>` — score any checkout or clean git archive (enables deterministic BEFORE vs AFTER comparison across revisions).
- `--evidence-dir <dir>` — emit tamper-evident `JOY-Local-DevKit` evidence (`run.json`, `checks.json`, `report.md`, `manifest.sha256`).
- `--case <id>` — run one eval case by ID.
- `--json` — print machine-readable JSON summary to stdout.

## Eval Taxonomy (10 Deterministic Cases)

1. `bundle-640kib-and-browser-isolation` — `640 KiB` chunk ceiling, zero eager `pixi.js`, zero `node:` browser imports, circular-chunk TDZ guard.
2. `rtl-scrollbar-ellipsis-layout` — flex-container ellipsis clipping (`BUG-v124-04`), `.joy-panel-root` scrollbar dead-gap (`BUG-v124-05`), RTL physical `left:`/`right:` properties, literal `U+200C` ZWNJ preservation.
3. `type-floor-css` — `T-D09` readable `>= 12px` floor (`11px` uppercase-only), catching `0.6875rem` and `0.74rem` regressions.
4. `cas-revision-and-idempotency` — 3-way `expectedRevision` (`REVISION_CONFLICT`) and `idempotencyKey` (`IDEMPOTENCY_CONFLICT` / replay) parity across Live MCP, Stdio MCP, and CLI.
5. `electron-ui-settle-focus-state` — React 19 `event.currentTarget` inside state updaters, scalar `currentActiveTool` parallel tool desync (`BUG-v124-03`), unnamed scroll containers (`BUG-v124-10`), focus return.
6. `ci-runner-policy-and-lockstep` — `ubuntu-latest` strictly limited to `ci.yml`/`ci-dev.yml`, zero `windows-*`/`macos-*`, SHA-256 Docker runner pins, 9-source version lockstep.
7. `windows-ipc-and-shell-hygiene` — Windows `--joy-media-parent-pipe` stdin EOF vs `--joy-media-parent-socket` (`BUG-v124-01`), `cmd.exe` / `shell: true` safety, PowerShell 5.1 `;` chaining, CRLF normalization.
8. `openfilm-bridge-and-offline-csp` — `openfilm-0.1` multi-driver frame resolution (`BUG-v124-07`), pure `f(t)` zero live `AudioContext`, strict `127.0.0.1` offline loopback CSP.
9. `vitest-dist-types-and-test-hygiene` — `vitest.config.ts` `dist-types/**` exclusion, zero unguarded `C:/jgp` scratch writes, zero-assertion eval detection, scoped `pnpm exec vitest run`.
10. `agent-instructions-and-skill-wiring` — root `AGENTS.md`, this skill, `package.json` `eval:agent`, zero Claude Code dependency, zero `.codegraph/` tracked, zero AGPL/GPL packages.

## Extending the Harness ("Turn Your History Into Evals")

When a new recurring bug or agent failure appears in transcripts, bug ledgers, or CI:

1. Add a pure validator in `tooling/agent-evals/validators.mjs` returning `{ ok, assertions, violations }`.
2. Add a paired **negative fixture** (must fail with exact `expectedRuleId`) and **positive fixture** (must pass with `assertions > 0`) in `tooling/agent-evals/fixtures.mjs`.
3. Wire a repo-level check in `runRepoCheck(repoRoot)` and document the invariant concisely in `AGENTS.md`.
4. Run `pnpm eval:agent` and `pnpm test:evals` — confirm `fail === 0`, `blocked === 0`, `inconclusive === 0`, `skipped === 0`, and `100%` negative-fixture detection.
