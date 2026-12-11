# SOUND-01 synthetic integrated harness

Prepared only; not executed or qualified. The following PowerShell command is an **opt-in future run** and writes a new retained `sound01-integrated-*` profile/cache/temp directory under this checkout:

```powershell
Set-Location C:\jgp\v114-candidate-port-ui-r37
node tooling/qa/sound01-integrated.mjs
```

It requires existing local TypeScript, Vite, and `apps/desktop/node_modules/electron/dist/electron.exe`; it does not install them or import the Electron npm package. It creates a hidden sandboxed Electron window with a synthetic profile and minimal child environment. The renderer denies permission requests; it creates no microphone, media element, device-output AudioContext, real media, project, or installed JOY profile. The only audio destination is an `OfflineAudioContext`. The protocol serves generated material in memory. A renderer request filter, disabled background networking, discard proxy, and DNS mapping restrict network access but do not establish an OS-wide network block; use independently enforced outbound isolation for a future run if required.

Two independently generated stereo buffer sources connect through the actual `connectPreviewMixSource` and `createPreviewMixBus` functions and the actual `PreviewMasterLimiter` controller. Vite builds the worklet in memory using the same worker URL import form as the application. The rendered channels are compared sample by sample (absolute tolerance 1e-6) against actual `renderOfflineAudio` output from the same synthetic sources for disabled and enabled states, enable/disable/re-enable transitions, and a reset at a render-quantum boundary. Cancel and dispose are compared against silence. The reset reference concatenates two independent offline renders; the fixture checks that it differs from uninterrupted limiter state. Each case records status transitions, peak, maximum sample error and first mismatch; errors or mismatches fail the process. Source and generated bundle hashes, runtime versions, and the retained scratch path are printed.

Reset uses a suspended offline context and waits for the controller's worklet reset and resume acknowledgements before resuming rendering. A timeout or sample mismatch fails the case; support for message dispatch while suspended remains unverified. Offline rendering permits exercising the real graph without a physical device, but does not establish real-time scheduling, playback seek wiring, media-element routing, encoded export, full application integration, device behavior, or preview/export parity outside these fixtures. No run result or parity is asserted by preparing these files.
