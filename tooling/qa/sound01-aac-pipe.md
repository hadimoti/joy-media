# SOUND-01 synthetic AAC pipe investigation

The qualification **fails** on the original fixture. The existing +0.12 peak allowance remains unchanged. Diagnostic mode measures both limiter states and controls but does not run or pass the qualification assertions.

```powershell
Set-Location C:\jgp\v114-candidate-port-ui-r37
node tooling/qa/sound01-aac-pipe.mjs C:\path\to\ffmpeg.exe
node tooling/qa/sound01-aac-pipe.mjs C:\path\to\ffmpeg.exe --diagnose
```

The script compiles the actual `renderOfflineAudio` module and dependencies in memory. It renders two seconds of synthetic 440 Hz left / 660 Hz right tones through the master bus with the limiter off and on at -6 dB, then pipes float stereo PCM through FFmpeg AAC-LC, 48 kHz, 128 kbit/s, fragmented MP4 and back to float PCM. FFmpeg uses stdin/stdout and pipe-only input protocols; the script refuses to run with `FFREPORT` set. It creates no media files or scratch directories. The executable is supplied by the operator; its identity is not independently verified.

## Results, 2026-12-05

Node v24.22.3; FFmpeg `n8.1.3-20260922`, `<USER_HOME>\AppData\Local\Microsoft\WinGet\Links\ffmpeg.exe`. The diagnostic prints the exact base encode/decode arguments and source hashes. Frame indices below are zero-based **decoded** indices, not delay-corrected timestamps. Peaks are absolute sample amplitudes, not true peaks.

| Limiter / channel | PCM peak | AAC decoded peak (frame) | Decoded interior peak (frame) | PCM to overall decoded increase |
| ----------------- | -------: | -----------------------: | ----------------------------: | ------------------------------: |
| Off / left        | 0.840000 |         1.178932 (11961) |              1.178932 (11961) |                       +0.338932 |
| Off / right       | 0.540000 |         0.756626 (36025) |              0.756626 (36025) |                       +0.216626 |
| On / left         | 0.501187 |          0.626276 (1550) |              0.559833 (13269) |                       +0.125089 |
| On / right        | 0.439349 |          0.440012 (1036) |              0.367426 (89733) |                       +0.000664 |

The interior is decoded frames `[4096, 91904)`; the initial region is `[0, 4096)` and the final region `[91904, 97280)`. These fixed windows exclude generous stream-edge margins, but are not a sample-accurate separation of encoder priming or padding. The decoded stream has 97,280 frames for 96,000 input frames. For the original middle second, comparing input with output shifted by 1,024 frames gives left/right RMS errors 0.05444/0.04760 off and 0.02026/0.00809 on, versus 1.10705/0.19725 off and 0.66135/0.11297 on without a shift. This is evidence of approximately 1,024 frames of delay for this path, not a general timing guarantee.

The off-state failure is not confined to encoder priming or an end transient. The left decoded peak exceeds the 0.96 allowance at 528 samples, from frame 1490 through 89089; 359 samples exceed digital full scale 1.0, of which 338 lie in the defined interior. The right exceeds its 0.66 allowance at 219 samples, from 4243 through 88244. For each successive 0.25-second decoded window, off-state left peaks are 1.1789, 1.1785, 0.9315, 0.9158, 0.9894, 0.9366, 0.8747 and 1.1721. These are recurring excursions, not a claim that every sample or every window exceeds the allowance. The final-region off peaks are 0.8647 left and 0.6187 right.

With the limiter enabled, the PCM left peak respects the -6 dB sample ceiling of 0.501187. AAC output nevertheless exceeds it: 6,022 decoded left samples are above the ceiling, including throughout the interior; the largest is in the initial region. Four consecutive samples at frames 1548–1551 exceed the existing ceiling + 0.12 allowance of approximately 0.621187; the 0.626276 peak would independently fail that check if execution reached it. Its interior peak is 0.559833, an increase of 0.058646 over the ceiling; all eight quarter-second windows have left peaks above the ceiling. No enabled decoded samples exceed 1.0 in this fixture. These observations do not prove a universal bound for the limiter or codec.

The original qualification reports the disabled PCM and decoded stats, then exits nonzero at the left peak assertion before measuring the enabled state. Its disabled left interior one-second RMS is 0.593970 before encoding and 0.588251 after decoding. The proximity of RMS values does not establish peak safety.

## Controls and interpretation

- An FFmpeg float-PCM-only pipe preserves the input bytes exactly in both states; it produces 96,000 frames. This checks the pipe and float format without AAC.
- Encoding the same inputs to ADTS and decoding with FFmpeg yields byte-identical float PCM to fragmented MP4 in both states (verified with SHA-256). The reproduced excursions therefore occur in the tested AAC encode/decode path and are not attributable to the MP4 container alone. This comparison does not distinguish encoder quantization from decoder reconstruction, nor establish behavior of other encoders or decoders.
- Applying 4,096-frame linear fades at both ends before encoding still yields off-state interior peaks of 1.188463 left and 0.817353 right; enabled interior peaks are 0.559840 and 0.377158. Removing the abrupt stream boundaries does not remove these interior excursions in this experiment.
- Padding the original PCM with 8,192 silent frames at each end before AAC encoding changes the results substantially: off-state overall peaks are 0.862511 and 0.557355, and enabled peaks are 0.502591 and 0.436979. This is a different encoder input and state, not a demonstration that padding is a safe production fix. AAC behavior here is sensitive to the input history, and neither the padding experiment nor these few fixtures establish a worst-case bound.

The measured float output above 1.0 can be clipped by a subsequent fixed-range conversion or playback path; the current experiment does not run such a conversion or establish audible clipping. A pre-encode sample limiter does not guarantee the same post-AAC sample ceiling, and this probe does not measure inter-sample true peak. If a delivered ceiling matters, qualify the actual delivery encoder and decoder over representative material, include codec headroom or other appropriate processing, and verify the delivered result; these measurements alone do not prescribe a safe headroom value.

This is independent FFmpeg qualification, not the Windows production `createOfflineAacTrack` WebCodecs/mediabunny encoder, Linux `muxNativeAac`, or complete export path. Matching nominal codec settings does not establish parity. No real-time playback, true-peak, full SOUND-01 acceptance, or production release claim follows. The provisional tolerances remain unchanged and the original failure remains open.

## Diagnostic result, 2026-12-05

The default qualification remains failing: decoded AAC exceeded its assumed peak tolerance. In the synthetic fragmented MP4 fixture, disabled PCM peak 0.840 decoded to 1.179; enabled -6 dBFS PCM peak 0.501 decoded to 0.626, with peaks above the PCM ceiling in the interior as well as near the start. The disabled channel had 528 samples above PCM peak + 0.12; the enabled channel had four. This is measured for one FFmpeg build and fixture, not a universal bound. The diagnostic evidence is retained at C:\jgp\v114-sound01-aac-diagnostic-20261205.ndjson. The 1024-sample alignment measurement is substantially better than zero shift, consistent with codec delay; it does not explain away measured peaks. The sample-peak limiter is pre-encode and does not guarantee encoded or true-peak ceilings. The original failing assertion is preserved.
