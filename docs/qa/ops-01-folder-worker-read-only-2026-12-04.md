# OPS-01 folder-worker continuation: read-only session

The integration test source is prepared but **has not been executed**. Its
separate worker thread, real catalog and folder, WAL observations, command
retries, and restart assertions are intended coverage, not observed evidence.
OPS-01 remains open. No fixture, worker bundle, database, WAL or SHM was
created in this session.

The test is Windows-only and, if later run, makes a fresh unique directory
under C:\jgp, prints its name, and retains it. Within that directory it writes
a worker bundle, a synthetic project folder, a catalog and their SQLite
sidecars. It does not request media previews or recovery uploads. It uses the
actual Windows folder implementation, which launches local PowerShell helpers
for filesystem qualification and guarding; those helpers receive temporary
JOY-specific environment variables, but the test does not set HOME or
CODEX_HOME. SQLite may checkpoint and remove its own WAL/SHM on close. This
describes intended future effects, not effects observed during this session.

The only intentional filesystem edits in this session were:

- Added and revised
  apps/desktop/src/store/project-folder-command-worker.integration.test.ts.
- Added this command-and-effects record.

The edits were made with the apply_patch tool, not shell commands. No test,
build, typecheck, worker, fixture, network request, GBrain operation, agent,
commit, or environment-variable change was run or performed.

All shell commands below were read-only and used
C:\jgp\v114-candidate-port-ui-r37 as their working directory. They are listed
in invocation order; independent calls in the same batch may have run in
parallel. The no-index whitespace inspections returned exit 1 because each
new file differs from /dev/null and printed no whitespace diagnostics. A
missing guessed file and a Windows wildcard passed literally to rg also
returned errors; neither command changed files.

~~~powershell
Get-Content -LiteralPath '<USER_HOME>\.agents.md'
Get-Content -LiteralPath '<USER_HOME>\.codex\plugins\cache\superpowers-dev\superpowers\7.0.2\skills\using-superpowers\SKILL.md'
Get-Content -LiteralPath '<USER_HOME>\.agents\skills\ponytail\SKILL.md'
Get-Content -LiteralPath '<USER_HOME>\.agents\skills\joy-storage-integrity\SKILL.md'
Get-Content -LiteralPath '<USER_HOME>\.agents\skills\joy-evidence-verification\SKILL.md'
Get-Content -LiteralPath '<USER_HOME>\.agents\skills\joy-slice-execution\SKILL.md'
git --no-optional-locks -c core.fsmonitor=false status --short --untracked-files=all
rg --files --hidden -g AGENTS.md -g '!node_modules' -g '!.git'
rg -n -i 'OPS-01|folder.worker|folder-worker' --glob '!pnpm-lock.yaml' --glob '!node_modules/**' --glob '!dist/**'
Get-ChildItem -LiteralPath '<USER_HOME>\Desktop\JOY-Media-v1.1.4-Plan' -Name
Get-Content -LiteralPath '<USER_HOME>\.codex\plugins\cache\superpowers-dev\superpowers\7.0.2\skills\using-superpowers\references\codex-tools.md'
Get-Content -LiteralPath '<USER_HOME>\.codex\plugins\cache\superpowers-dev\superpowers\7.0.2\skills\test-driven-development\SKILL.md'
Get-Content -LiteralPath '<USER_HOME>\.codex\plugins\cache\superpowers-dev\superpowers\7.0.2\skills\verification-before-completion\SKILL.md'
Get-Content -LiteralPath '<USER_HOME>\.codex\plugins\cache\superpowers-dev\superpowers\7.0.2\skills\brainstorming\SKILL.md'
rg --files --hidden -g AGENTS.md -g '!node_modules' -g '!.git'
Get-ChildItem -LiteralPath '<USER_HOME>\Desktop\JOY-Media-v1.1.4-Plan' -Name
rg -n -i 'OPS-01|folder.worker|folder-worker' apps/desktop/src/store packages/project-persistence/src docs/qa/ops-01-t3-folder-concurrency.md docs/qa/ops-01-t3-isolated-native-attempt-2026-12-03.md
git --no-optional-locks -c core.fsmonitor=false status --short -- apps/desktop/src/store/project-folder-worker.ts apps/desktop/src/store/project-folder-worker.test.ts apps/desktop/src/store/project-folder-service.ts apps/desktop/src/store/project-folder-command-bridge.test.ts docs/qa/ops-01-t3-folder-concurrency.md docs/qa/ops-01-t3-isolated-native-attempt-2026-12-03.md
Get-Content -LiteralPath '<USER_HOME>\.codex\plugins\cache\superpowers-dev\superpowers\7.0.2\skills\using-superpowers\references\codex-tools.md'
Get-Content -LiteralPath 'docs\qa\ops-01-t3-isolated-native-attempt-2026-12-03.md'
Get-Content -LiteralPath 'docs\qa\ops-01-t3-folder-concurrency.md'
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-command-bridge.test.ts'
Get-Content -LiteralPath '<USER_HOME>\Desktop\JOY-Media-v1.1.4-Plan\slices\OPS-01.md'
Get-Content -LiteralPath '<USER_HOME>\Desktop\JOY-Media-v1.1.4-Plan\MODEL-AND-AGENT-POLICY.md'
Get-Content -LiteralPath '<USER_HOME>\Desktop\JOY-Media-v1.1.4-Plan\HANDOFF.md' -TotalCount 180
rg -n 'command\.(apply|undo|redo)|wal_checkpoint|journal_mode' apps/desktop/src/store packages/project-persistence/src tooling/qa/src -g '*.test.ts'
rg -n 'createProjectFolderWorkerRuntime|command\.(apply|undo|redo)|head\.(read|commit)|catalogPath|projectsRoot|async close|shutdown' apps/desktop/src/store/project-folder-worker.ts apps/desktop/src/store/project-folder-worker-protocol.ts
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-duplicate.test.ts' -TotalCount 220
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-preview.test.ts' -TotalCount 200
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-command-bridge.test.ts'
Get-Content -LiteralPath 'tooling\qa\src\project-folder-cross-process.test.ts' -TotalCount 260
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-worker.ts' -TotalCount 260
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-worker.ts' | Select-Object -Skip 500 -First 245
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-worker.ts' | Select-Object -Skip 815 -First 70
rg -n 'export (async )?function (createProjectFolder|openProjectFolder|withProjectFolderOperation|captureProjectFolderBinding)|journal_mode|project.sqlite|class SqliteProjectFolderCatalog|constructor\(' packages/project-persistence/src/project-folder-store.ts packages/project-persistence/src/project-folder-catalog.ts
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-command-bridge.test.ts' -TotalCount 130
Get-Content -LiteralPath 'apps\desktop\package.json'
rg -n 'function createEmptyEditorProject|function emptySpikeProject|tracks:|track-0' packages/project-schema/src packages/test-fixtures/src
Get-Content -LiteralPath 'packages\project-persistence\src\project-folder-store.ts' | Select-Object -Skip 175 -First 150
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-worker.ts' | Select-Object -Skip 300 -First 135
Get-Content -LiteralPath 'packages\project-persistence\src\project-folder-catalog.ts' -TotalCount 130
Get-Content -LiteralPath 'packages\project-persistence\src\project-head-store.ts' -TotalCount 150
Get-Content -LiteralPath 'packages\project-schema\src\editor-project-factory.ts' -TotalCount 110
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-service.ts' | Select-Object -Skip 130 -First 175
Get-Content -LiteralPath 'apps\desktop\vitest.config.ts'
Get-Content -LiteralPath 'vitest.config.ts'
Get-Content -LiteralPath 'tsconfig.base.json'
Get-Content -LiteralPath 'packages\project-persistence\package.json'
Get-Content -LiteralPath 'packages\commands\package.json'
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-service.ts' -TotalCount 115
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-worker-protocol.ts' -TotalCount 160
Get-Content -LiteralPath 'packages\project-persistence\src\project-folder-store.ts' | Select-Object -Skip 80 -First 65
rg -n 'readSavedProjectHeadFromDatabase|readProjectHeadRequestFromDatabase|project_head_command_history|project_head_receipts' packages/project-persistence/src/project-head-store.ts packages/project-persistence/src/command*.ts
rg -n 'createProjectFolderWorkerRuntime|project-folder.*command|mkdtempSync\(.*jgp|ops01.*real' docs/qa apps/desktop/src/store packages/project-persistence/src -g '*.md' -g '*.ts'
Get-Content -LiteralPath 'packages\project-persistence\src\command-head-store.ts' -TotalCount 240
rg -n 'function executeSqliteProjectCommand|function undoSqliteProjectCommand|function redoSqliteProjectCommand|type ProjectCommandReceipt|interface ProjectCommandReceipt' packages/project-persistence/src -g '*.ts'
Get-Content -LiteralPath 'packages\project-persistence\src\project-folder-catalog.ts' | Select-Object -Skip 45 -First 80
Get-Content -LiteralPath 'packages\project-persistence\src\project-head-store.ts' | Select-Object -Skip 245 -First 115
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-worker.ts' | Select-Object -Skip 655 -First 115
Get-Content -LiteralPath 'packages\project-persistence\src\desktop.ts' -TotalCount 180
Get-Content -LiteralPath 'packages\project-persistence\src\command-head-cas-process.test.ts' -TotalCount 180
Get-Content -LiteralPath 'packages\project-persistence\src\command-head-writer.ts' -TotalCount 220
rg -o "@joy-media/[A-Za-z0-9_./-]+" apps/desktop/src/store packages/project-persistence/src packages/commands/src packages/project-schema/src packages/audio-core/src packages/plugin-sdk/src -g '*.ts' -g '!*.test.ts' | Sort-Object -Unique
rg -n 'import\.meta|createRequire|__dirname|require\(' apps/desktop/src/store packages/project-persistence/src packages/commands/src packages/project-schema/src packages/audio-core/src packages/plugin-sdk/src -g '*.ts' -g '!*.test.ts'
Get-Content -LiteralPath 'packages\project-persistence\src\project-folder-store.ts' -TotalCount 82
Get-Content -LiteralPath 'apps\desktop\tsconfig.json'
Get-Content -LiteralPath 'packages\project-persistence\src\project-folder-create.ts' -TotalCount 120
Get-Content -LiteralPath 'packages\project-persistence\src\project-folder-contract.ts' -TotalCount 90
rg -n 'process\.resourcesPath|electron|from .*electron|import\.meta' apps/desktop/src/main/paired-title-action.ts apps/desktop/src/main/local-media-response.ts apps/desktop/src/store/saved-folder-original-service.ts apps/desktop/src/store/project-folder-preview-snapshots.ts
rg --no-filename -o "@joy-media/[A-Za-z0-9_./-]+" packages/agent-tools/src packages/audio-core/src packages/commands/src packages/expression-core/src packages/motion-core/src packages/plugin-sdk/src packages/project-persistence/src packages/project-schema/src packages/transition-shaders/src apps/desktop/src/store -g '*.ts' -g '!*.test.ts' | Sort-Object -Unique
rg --files packages/plugin-sdk/src | rg 'browser'
Get-Content -LiteralPath 'apps\desktop\src\main\local-media-response.ts' -TotalCount 60
Get-Content -LiteralPath 'apps\desktop\src\main\paired-title-action.ts' -TotalCount 50
Get-ChildItem -LiteralPath 'C:\jgp','C:\jgp\v114-candidate-port-ui-r37','C:\jgp\v114-candidate-port-ui-r37\apps','C:\jgp\v114-candidate-port-ui-r37\apps\desktop','C:\jgp\v114-candidate-port-ui-r37\apps\desktop\src','C:\jgp\v114-candidate-port-ui-r37\apps\desktop\src\store' -Force -Filter AGENTS.md -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName
Test-Path -LiteralPath 'apps\desktop\src\store\project-folder-command-worker.integration.test.ts'
Get-Content -LiteralPath 'packages\commands\src\commands.ts' | Select-String -Pattern "timeline.setTrackMuted" -Context 3,12
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-command-worker.integration.test.ts'
Get-Content -LiteralPath 'packages\commands\src\commands.ts' | Select-String -Pattern '^function applySetTrackMuted' -Context 0,30
rg --no-filename -o "@joy-media/[A-Za-z0-9_./-]+" packages/agent-tools/src packages/audio-core/src packages/commands/src packages/expression-core/src packages/job-protocol/src packages/motion-core/src packages/plugin-sdk/src packages/project-persistence/src packages/project-schema/src packages/provider-sdk/src packages/transition-shaders/src apps/desktop/src/store -g '*.ts' -g '!*.test.ts' | Sort-Object -Unique
git --no-optional-locks -c core.fsmonitor=false diff --no-index --check -- /dev/null apps/desktop/src/store/project-folder-command-worker.integration.test.ts
git --no-optional-locks -c core.fsmonitor=false status --short -- apps/desktop/src/store/project-folder-command-worker.integration.test.ts apps/desktop/src/store/project-folder-command-bridge.test.ts apps/desktop/src/store/project-folder-worker.ts packages/project-persistence/src/project-folder-store.ts
rg -n '@joy-media/render-ir|@joy-media/' packages/provider-sdk/src packages/job-protocol/src -g '*.ts' -g '!*.test.ts'
rg -n 'project_head_receipts|applied|head_revision' packages/project-persistence/src/project-head-store.ts | Select-Object -Last 35
rg -n 'export interface ProjectHeadReceipt|interface ProjectHeadReceipt|function readSavedProjectHeadFromDatabase' packages/project-persistence/src/project-head-store.ts
rg --no-filename -o "@joy-media/[A-Za-z0-9_./-]+" packages/render-ir/src -g '*.ts' -g '!*.test.ts' | Sort-Object -Unique
Get-Content -LiteralPath 'packages\project-persistence\src\project-head-store.ts' | Select-Object -Skip 65 -First 17
Get-Content -LiteralPath 'packages\job-protocol\src\index.ts' -TotalCount 80
rg -n "from '\.\./" apps/desktop/src/store/project-folder-worker.ts apps/desktop/src/store/project-documents.ts apps/desktop/src/store/project-folder-preview.ts apps/desktop/src/store/project-folder-package.ts apps/desktop/src/store/project-folder-proxy.ts apps/desktop/src/store/project-folder-proxy-jobs.ts apps/desktop/src/store/saved-folder-original.ts
rg -n 'tmpdir|rmSync|rm\(|unlink|process\.env|mkdtemp' apps/desktop/src/store/project-folder-command-worker.integration.test.ts apps/desktop/src/store/project-folder-recovery.ts apps/desktop/src/store/project-folder-preview-snapshots.ts apps/desktop/src/store/saved-folder-original.ts apps/desktop/src/store/project-folder-proxy.ts
git --no-optional-locks -c core.fsmonitor=false diff --no-index --check -- /dev/null apps/desktop/src/store/project-folder-command-worker.integration.test.ts
rg -n 'constructor|releaseAll|abortAll|releaseProject|abortProject' apps/desktop/src/store/project-folder-recovery.ts apps/desktop/src/store/project-folder-preview-snapshots.ts apps/desktop/src/store/saved-folder-original.ts apps/desktop/src/store/project-folder-proxy-jobs.ts
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-recovery.ts' | Select-Object -Skip 180 -First 60
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-preview-snapshots.ts' | Select-Object -Skip 55 -First 48
Get-Content -LiteralPath 'apps\desktop\src\store\saved-folder-original.ts' | Select-Object -Skip 170 -First 90
Test-Path -LiteralPath 'docs\qa\ops-01-folder-worker-read-only-2026-12-04.md'
Get-Content -LiteralPath 'apps\desktop\src\store\project-folder-command-worker.integration.test.ts' | Select-Object -Last 75
git --no-optional-locks -c core.fsmonitor=false status --short -- apps/desktop/src/store/project-folder-command-worker.integration.test.ts docs/qa/ops-01-folder-worker-read-only-2026-12-04.md
git --no-optional-locks -c core.fsmonitor=false diff --no-index --check -- /dev/null apps/desktop/src/store/project-folder-command-worker.integration.test.ts
git --no-optional-locks -c core.fsmonitor=false diff --no-index --check -- /dev/null docs/qa/ops-01-folder-worker-read-only-2026-12-04.md
git --no-optional-locks -c core.fsmonitor=false status --short -- apps/desktop/src/store/project-folder-command-worker.integration.test.ts docs/qa/ops-01-folder-worker-read-only-2026-12-04.md
Get-Content -LiteralPath 'docs\qa\ops-01-folder-worker-read-only-2026-12-04.md'
~~~
