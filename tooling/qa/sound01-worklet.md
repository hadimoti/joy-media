# SOUND-01 synthetic Electron AudioWorklet harness

Prepared only; this harness has not been run or qualified. From PowerShell:

```powershell
Set-Location C:\jgp\v114-candidate-port-ui-r37
node tooling/qa/sound01-worklet.mjs
```

The command requires the existing local TypeScript package and `apps/desktop/node_modules/electron/dist/electron.exe`; it never installs dependencies or imports the Electron npm package. It retains a new `sound01-synthetic-*` directory under this checkout, containing Electron profile/cache/temp data. The child receives a minimal environment with synthetic USERPROFILE, APPDATA, LOCALAPPDATA and TEMP locations; HOME and credentials are not passed. It does not open JOY, an existing profile, media files, a microphone, or a physical audio output. It creates a hidden sandboxed window and uses an `OfflineAudioContext` with deterministic generated stereo samples.

The actual worklet and effects TypeScript are transpiled and bundled in memory; source and bundle SHA-256 hashes are reported. The worklet output is compared sample by sample with the actual offline `StereoPeakLimiter` for default bypass, disabled bypass, enabled processing over multiple render quanta, and a reset after a suspended block boundary. The fixture checks that reset and retained-state reference outputs differ. The harness waits for matching reset and resume acknowledgements; dispatch while suspended remains unverified. A mismatch, processor error, timeout, or launch failure exits nonzero.

The renderer session denies permission requests and cancels requests outside the in-memory custom scheme; the process also disables background networking, uses a loopback discard proxy, and prevents DNS resolution. These application-level controls do not prove an OS-wide network block for every Electron subprocess. Use an independently enforced outbound network block when running if network isolation must be established. This is a narrow synthetic worklet qualification, not preview routing, physical-device qualification, or application parity evidence.
