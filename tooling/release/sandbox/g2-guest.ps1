# Run in a newly launched Windows Sandbox with networking disabled.
# C:\in is read-only. C:\out is reserved for the acceptance evidence.
$ErrorActionPreference = 'Stop'
$installed = Join-Path $env:LOCALAPPDATA 'Programs\JOY Media'
$evidence = 'C:\out'
$work = Join-Path $env:TEMP ('joy-media-g2-' + [Guid]::NewGuid().ToString('N'))
$localResults = Join-Path $work 'golden'
$progress = Join-Path $evidence 'progress.log'
$receipt = [ordered]@{
    schema = 'joy-media.g2-clean-windows/1'
    startedAt = [DateTime]::UtcNow.ToString('o')
    candidate = (Get-Content 'C:\in\candidate.sha' -Raw).Trim()
    success = $false
}
function Report-Progress([string]$Message) {
    Add-Content -LiteralPath $progress -Value ([DateTime]::UtcNow.ToString('o') + ' ' + $Message)
}
try {
    Report-Progress 'Verifying clean sandbox and installer'
    if ($receipt.candidate -notmatch '^[a-f0-9]{40}$') { throw 'Invalid candidate SHA.' }
    if ($env:USERNAME -ne 'WDAGUtilityAccount') { throw 'The acceptance runner must run in Windows Sandbox.' }
    if (Test-Path -LiteralPath $installed) { throw 'The Sandbox already contains a JOY Media installation.' }
    $adapters = @(Get-NetAdapter -ErrorAction Stop)
    $receipt.adapterCount = $adapters.Count
    if ($adapters.Count -ne 0) { throw 'Sandbox networking must be disabled.' }
    $receipt.os = [Environment]::OSVersion.Version.ToString()
    [void](New-Item -Path $work -ItemType Directory)
    $setup = Join-Path $work 'joy-media-setup.exe'
    Copy-Item -LiteralPath 'C:\in\joy-media-setup.exe' -Destination $setup
    $receipt.setupSha256 = (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($receipt.setupSha256 -ne (Get-Content 'C:\in\expected.sha256' -Raw).Trim()) {
        throw 'Installed input does not match the candidate checksum.'
    }
    $installation = Start-Process -FilePath $setup -ArgumentList '/s' -Wait -PassThru -WindowStyle Hidden
    $receipt.setupExit = $installation.ExitCode
    if ($installation.ExitCode -ne 0) { throw 'The installer returned a failure.' }
    $executable = Join-Path $installed 'joy-media.exe'
    $receipt.installedSha256 = (Get-FileHash -LiteralPath $executable -Algorithm SHA256).Hash.ToLowerInvariant()

    Report-Progress 'Checking the installed command aliases'
    Push-Location (Join-Path $installed 'bin')
    try {
        $receipt.powerShellCli = (& '.\joy.cmd' --version --json | Out-String | ConvertFrom-Json)
        if ($LASTEXITCODE -ne 0) { throw 'joy.cmd failed in Windows PowerShell.' }
        $receipt.cmdCli = (& cmd.exe /d /c 'joy-media.cmd --version --json' | Out-String | ConvertFrom-Json)
        if ($LASTEXITCODE -ne 0) { throw 'joy-media.cmd failed in cmd.exe.' }
        if ($receipt.powerShellCli.version -ne '1.1.3' -or $receipt.cmdCli.version -ne '1.1.3') {
            throw 'The installed CLI aliases did not identify v1.1.3.'
        }
    } finally { Pop-Location }

    Report-Progress 'Creating, editing, encoding and reopening the synthetic project'
    $env:ELECTRON_RUN_AS_NODE = '1'
    try {
        $golden = Start-Process -FilePath $executable -Wait -PassThru -WindowStyle Hidden `
            -ArgumentList ('"C:\in\g2-cli-golden.mjs" installed "' + $installed + '" "' + $localResults + '"') `
            -RedirectStandardOutput (Join-Path $evidence 'golden-stdout.log') `
            -RedirectStandardError (Join-Path $evidence 'golden-stderr.log')
    } finally { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
    $receipt.goldenExit = $golden.ExitCode
    if ($golden.ExitCode -ne 0) { throw 'The installed golden command or Desktop reopen failed.' }
    $report = Get-Content -LiteralPath (Join-Path $localResults 'golden.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $actualSha256 = (Get-FileHash -LiteralPath (Join-Path $localResults 'JOY golden program.mp4') -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($report.encoded.sha256 -ne $actualSha256) { throw 'The emitted MP4 did not match its verified hash.' }
    $receipt.movieSha256 = $actualSha256
    $receipt.success = $true
} catch {
    $receipt.error = $_.Exception.Message
    Report-Progress $receipt.error
} finally {
    if (Test-Path -LiteralPath $localResults) {
        Get-ChildItem -LiteralPath $localResults -File | Copy-Item -Destination $evidence
    }
    $receipt.completedAt = [DateTime]::UtcNow.ToString('o')
    [IO.File]::WriteAllText((Join-Path $evidence 'clean-windows.json'),
        (($receipt | ConvertTo-Json -Depth 8) + [Environment]::NewLine), [Text.UTF8Encoding]::new($false))
    Report-Progress 'script finished'
}
if (-not $receipt.success) { exit 1 }
