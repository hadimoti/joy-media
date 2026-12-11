# Synthetic proxy seek evidence — 2026-12-04

Electron 44.3.0 / Chromium 152.0.7977.78, Windows. Source SHA-256 c2fc09042d15b4236ee0466b42350518853b36831a53c68de1da0ba5806c3af2; proxy SHA-256 ba64a4a70bba06e47d40953ae09738cb2457c15b5ea8f71a5522a093eec72b65. Encoder SHA-256 7d2001d786a60c867e55a7dd197b32fe5c62a2843f9ff658dc9d838f6f923772; harness SHA-256 7d593a02964da1a10386719c9d322cc1b1988dc36e7dd7845947aeb6a0c3648d and a58c56df6d0ace188e0f98c18b3a4a1e7f7d17863c7ef2138f244329990a91c7.

The corrected seek positions 1.9, 2.0, 2.05, 2.25, 2.55, 2.8 and repeated 2.05 seconds all matched under the harness thresholds; both duration values were 2.916667 seconds, and repeated frame error was zero. Seek before the two-second start clamped to two seconds for both. Four interior samples passed the frame discrimination check. The first run failed because two proposed positions exceeded the fixture duration; they were corrected before this passing run. Synthetic scratch retained at C:\jgp\v114-candidate-port-ui-r37\port04-synthetic-seek-RBWXtj.

This covers one synthetic fixture, selected seeks and this Electron runtime only. It does not prove general browser seeks, negative timestamps, frame durations, other edit lists, real-project behavior or final export. Playback remains disconnected.
