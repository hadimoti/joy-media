# Windows Sandbox lifecycle runs

These scripts produce the receipts that the local-only release gate reads
(`pnpm release:gate:local`, check `lifecycle-evidence`). Both run in a clean Windows Sandbox
with networking off. The Sandbox user is `WDAGUtilityAccount`; the host install, profile and
`joy://` key are never touched.

| Run                                                                                          | Script          | Receipt (file under `docs/release/attended/<candidate-sha>/`) |
| -------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------- |
| Clean install: install, open, close, uninstall                                               | `lifecycle.ps1` | `sandbox-lifecycle.json`                                      |
| Upgrade from v1.0.2 (zip): v1.0.2 installed and run, the candidate over it, uninstall        | `upgrade.ps1`   | `sandbox-upgrade.json`                                        |
| Upgrade from v1.1.0 (setup exe): v1.1.0 installed and run, the candidate over it, uninstall  | `upgrade.ps1`   | `sandbox-upgrade-from-1.1.0.json`                             |
| Upgrade from the shipped v1.1.2 setup exe: install and run, the candidate over it, uninstall | `upgrade.ps1`   | `sandbox-upgrade-from-1.1.2.json`                             |

Run them with the helper (it starts the Sandbox, waits for the script, copies the receipt out):

```powershell
$sha = git rev-parse HEAD
$dir = "docs\release\attended\$sha"
.\tooling\release\sandbox\run-sandbox.ps1 -Kind lifecycle -SetupExe apps\desktop\dist\releases\joy-media-setup.exe `
  -OutDir C:\jgp\sandbox-lifecycle-$sha -Receipt $dir\sandbox-lifecycle.json
# close the Sandbox window, then (the candidate version is passed, never assumed):
.\tooling\release\sandbox\run-sandbox.ps1 -Kind upgrade -SetupExe apps\desktop\dist\releases\joy-media-setup.exe `
  -ToVersion <candidate x.y.z> -V102Zip <path>\joy-media-windows-x64-v1.0.2.zip `
  -OutDir C:\jgp\sandbox-upgrade-$sha -Receipt $dir\sandbox-upgrade.json
# close the Sandbox window, then the same from the v1.1.0 setup exe:
.\tooling\release\sandbox\run-sandbox.ps1 -Kind upgrade -SetupExe apps\desktop\dist\releases\joy-media-setup.exe `
  -ToVersion <candidate x.y.z> -FromSetupExe <path>\joy-media-setup-1.1.0.exe -FromVersion 1.1.0 -FromSha256 <sha256 of that exe> `
  -OutDir C:\jgp\sandbox-upgrade-110-$sha -Receipt $dir\sandbox-upgrade-from-1.1.0.json
# close the Sandbox window, then upgrade from the archived shipped v1.1.2 setup:
.\tooling\release\sandbox\run-sandbox.ps1 -Kind upgrade -SetupExe apps\desktop\dist\releases\joy-media-setup.exe `
  -ToVersion <candidate x.y.z> -FromSetupExe C:\jgp\v111\evidence\JOY-V112-EXECUTION\final-2f8a793f\artifacts\joy-media-setup.exe `
  -FromVersion 1.1.2 -FromSha256 5d7264d543376c89c9eeaa6842003574ca7b110a060d13c6b16c7e8851cba00b `
  -OutDir C:\jgp\sandbox-upgrade-112-$sha -Receipt $dir\sandbox-upgrade-from-1.1.2.json
```

The gate needs all three upgrade receipts (`sandbox-upgrade.json` from 1.0.2,
`sandbox-upgrade-from-1.1.0.json` from 1.1.0, and `sandbox-upgrade-from-1.1.2.json` from 1.1.2);
each must end on the candidate version from `apps/desktop/package.json`. The v1.1.2 receipt is
accepted only for the archived setup SHA-256 shown above; the runner and gate both enforce that
pin. `-DryRun` validates this upgrade input and prints its offline Sandbox configuration without
starting Windows Sandbox.

The gate (`tooling/release/src/sandbox-lifecycle-receipt.ts`) accepts a receipt only when:

- the run reports the Sandbox user and finished after it started;
- the setup it installed has the SHA-256 of the candidate's `joy-media-setup.exe` (from the release
  `SHA256SUMS.txt`), so a receipt for another build is refused;
- every required step passed and no `error` step was recorded;
- the install folder, uninstaller registration, user PATH entry and shortcuts are gone after the
  uninstall, and (upgrade) the app data folder and its files survive the upgrade and the uninstall.
- the clean lifecycle receipt also includes successful joy and joy-media version checks and a
  render manifest written from the bundled offline-smoke project.

The clean lifecycle run can also include the optional offline smoke step after install. Add
`-OfflineSmoke` to `run-sandbox.ps1` to run `offline-smoke.ps1`; it launches the installed app,
imports and exports the bundled fixture, then runs `joy-media doctor` and `joy-media render`.
The generated `offline-smoke.json` records those five results and the `Get-NetAdapter` output.
The runner writes `<Networking>Disable</Networking>` in the `.wsb` file. The receipt assigns zero
egress by construction only when `Get-NetAdapter` returns no adapters. Use `-DryRun` to print the
same `.wsb` XML and validate temporary fixture receipts without starting Windows Sandbox.

```powershell
.\tooling\release\sandbox\run-sandbox.ps1 -Kind lifecycle -SetupExe <setup.exe> `
  -OutDir <new-output-folder> -Receipt <receipt.json> -OfflineSmoke
```

The v1.0.2 installer zip must match the released SHA-256 (`e59ee15f2f881cd6620ad59e9f1d9fdc4f9b82efaf221f4e6041c079978d59ca`).
