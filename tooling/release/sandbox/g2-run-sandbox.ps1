[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Package,
    [Parameter(Mandatory = $true)][string]$EvidenceDirectory,
    [switch]$Portable
)

$ErrorActionPreference = 'Stop'
$packagePath = (Resolve-Path -LiteralPath $Package).Path
$packageName = if ($Portable) { 'joy-media-windows-x64-v1.1.3.zip' } else { 'joy-media-setup.exe' }
if ((Split-Path -Leaf $packagePath) -ne $packageName) { throw 'The package filename does not match the requested mode.' }
if (Get-Process -Name WindowsSandboxRemoteSession,vmmemWindowsSandbox -ErrorAction SilentlyContinue) {
    throw 'A Windows Sandbox is already running.'
}
if (Test-Path -LiteralPath $EvidenceDirectory) { throw 'EvidenceDirectory must be a fresh directory.' }

$releaseDirectory = Split-Path -Parent $packagePath
$manifest = Get-Content -LiteralPath (Join-Path $releaseDirectory 'joy-media-release-manifest.json') -Raw | ConvertFrom-Json
if ($manifest.targetCommit -notmatch '^[a-f0-9]{40}$') { throw 'The package must identify the exact Git commit.' }
$digest = (Get-FileHash -LiteralPath $packagePath -Algorithm SHA256).Hash.ToLowerInvariant()
$entry = @($manifest.artifacts | Where-Object { $_.fileName -eq $packageName })
if ($entry.Count -ne 1 -or $entry[0].sha256 -ne $digest) { throw 'The selected package did not match its build manifest.' }

$base = [IO.Path]::GetFullPath($EvidenceDirectory)
$inDirectory = Join-Path $base 'in'
$outDirectory = Join-Path $base 'out'
[void](New-Item -ItemType Directory -Path $inDirectory, $outDirectory -Force)
Copy-Item -LiteralPath $packagePath -Destination $inDirectory
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'g2-guest.ps1'),(Join-Path $PSScriptRoot 'g2-cli-golden.mjs') -Destination $inDirectory
Set-Content -LiteralPath (Join-Path $inDirectory 'candidate.sha') -Value $manifest.targetCommit -Encoding ascii
Set-Content -LiteralPath (Join-Path $inDirectory 'expected.sha256') -Value $digest -Encoding ascii
$hostIn = [Security.SecurityElement]::Escape($inDirectory)
$hostOut = [Security.SecurityElement]::Escape($outDirectory)
$argument = if ($Portable) { ' -Portable' } else { '' }
$config = @"
<Configuration>
  <Networking>Disable</Networking>
  <MappedFolders>
    <MappedFolder><HostFolder>$hostIn</HostFolder><SandboxFolder>C:\in</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$hostOut</HostFolder><SandboxFolder>C:\out</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\in\g2-guest.ps1$argument</Command></LogonCommand>
</Configuration>
"@
$wsb = Join-Path $base 'run.wsb'
Set-Content -LiteralPath $wsb -Value $config -Encoding UTF8
Write-Output "Evidence directory $base"
Write-Output "Candidate $($manifest.targetCommit) package $digest"
Start-Process -FilePath "$env:SystemRoot\System32\WindowsSandbox.exe" -ArgumentList ('"' + $wsb + '"') -WindowStyle Hidden
