# Recreate the two sharper synthetic sample variants without changing legacy media.
# Requires the pinned FFmpeg build; outputs must be a new empty destination.
param(
  [Parameter(Mandatory = $true)][string]$OutDir,
  [Parameter(Mandatory = $true)][string]$Ffmpeg
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$expectedTool = '52a4165ed9987e54de628595075ab2da96cf37ef272cbe70b1d8b0e304895163'
if ((Get-FileHash -LiteralPath $Ffmpeg -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedTool) {
  throw 'The pinned FFmpeg executable does not match.'
}
$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
$media = Join-Path $root 'apps\editor-web\public\media\reference'
$out = [System.IO.Path]::GetFullPath($OutDir)
if (Test-Path -LiteralPath $out) { throw 'Output directory already exists; preserve it.' }
New-Item -ItemType Directory -Path $out -ErrorAction Stop | Out-Null
$fixtures = @(
  @{ name = 'intro'; source = 'testsrc2=size=1080x1920:rate=30'; old = '251bfbd224c94447c39fbd8f5d58b58130e9c773e6a304a3de6e74f5325b66a7'; expected = '226eb7a8b17a03c04b4ec8286893366dab93989cb6bfd4fdc6cf0d434f1fadf8'; filterThreads = $true },
  @{ name = 'product'; source = 'mandelbrot=size=1080x1920:rate=30'; old = '908ad9eaf7bb739fab7565b77126816c333e8d952df0abca08f837b455868484'; expected = 'f1377aaf1fbadbec5129d521228e428d9d4222f87055960d326ee2703279f57d'; filterThreads = $true }
)
foreach ($fixture in $fixtures) {
  $original = Join-Path $media ("asset-{0}.mp4" -f $fixture.name)
  if ((Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash.ToLowerInvariant() -ne $fixture.old) {
    throw 'Legacy input bytes differ.'
  }
  $output = Join-Path $out ("asset-{0}-sharp.mp4" -f $fixture.name)
  $options = @('-hide_banner', '-v', 'error', '-n', '-fflags', '+bitexact')
  if ($fixture.filterThreads) { $options += @('-filter_threads', '1') }
  $options += @('-f', 'lavfi', '-i', $fixture.source, '-i', $original,
    '-map', '0:v:0', '-map', '1:a:0', '-t', '30', '-c:v', 'libx264', '-threads', '1',
    '-preset', 'veryfast', '-profile:v', 'main', '-pix_fmt', 'yuv420p', '-b:v', '600k',
    '-maxrate', '720k', '-bufsize', '1440k', '-c:a', 'copy', '-movflags', '+faststart', $output)
  & $Ffmpeg @options
  if ($LASTEXITCODE -ne 0) { throw 'FFmpeg did not complete; preserve the output directory.' }
  if ((Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash.ToLowerInvariant() -ne $fixture.expected) {
    throw 'Output differs from the frozen candidate bytes; preserve it for review.'
  }
}
