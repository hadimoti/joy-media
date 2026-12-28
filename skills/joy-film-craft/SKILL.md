---
name: joy-film-craft
description: Make one short film end to end in JOY Media from an open brief - a launch film, title sequence, showreel, Instagram Reel, vertical Short, or 3D social clip. Use when the film is yours to make inside a JOY project.
license: Apache-2.0
---

# JOY film craft

Adapted from `make-the-film` (Apache-2.0); attribution and notices ship beside this file.

Start from the supplied subject, audience and constraints. For a brief, script or review only, give the plan or findings and leave the project unchanged. For production, use the capabilities exposed in this session. Keep the work editable and stay within the requested deliverables. Do not publish.

Aim for three host turns, with at most two more for repair and recheck. Use bounded calls and inspect their evidence. Never poll in a loop.

## 1. Say the film, inspect once

Say it in two sentences. What happens, and what is different at the end? Tie the promise to a visible result. Inspect the revision, tracks, capabilities and fonts. Separate supplied facts and locked copy from inferred choices.

Give each beat a subject, action and consequence. Name its source, time range and the frame that best proves it. If two shots could trade places without changing the story, find the cause that connects them or cut one. Use the actual project rate and zero-based frame indices.

## 2. Source, place and stage

Start with imported media. Use [joy-media-assets](../joy-media-assets/SKILL.md) for missing roles before cloud stock. Check the real source, usage rights, duration and crop. Inspect GLBs with `joy-media scene inspect-glb` when available. Record required credits.

- Choose a view where the subject reads without the caption. At the tightest crop keep a defining contour, surface detail or working joint visible. If an angle flattens it into an anonymous shape, compare another saved view at the same pose. A stand or placeholder cannot replace a specified subject. If the required asset is missing, flag the gap and offer a viable alternative.
- Pick a camera move for what it reveals. Check scale, grounded contact, pivots, shadows and the path of the strongest highlight. Inspect shared scene uses before changing a view or light. For a one-way take that should settle, use `clamp` when supported. `hold` freezes the start and `loop` repeats.
- Track an edge or gesture through a cut. Match direction and speed unless the story turns. Align a sync effect by its first audible attack after any lead-in. Leave space for dialogue and the decay.

Prepare one reversible edit against the inspected revision through the host's approval flow. Identify the highest-risk frame for the workprint. A plan or successful operation alone cannot establish what the viewer sees.

## 3. Workprint, look, one repair

When available, request one synced workprint with the proof frame. Play at speed, then step the opening, both sides of each join, peak overlap, fastest motion, proof and last frame. Check for jumps, duplicate images, missing frames and unreadable text. Inspect actual glyphs at full resolution and destination size on the lowest-contrast frame and through exit.

For each defect, give the frame or time, what a viewer misses and the smallest correction. Batch at most one repair against the current revision and recheck the affected frames and neighbors. Keep unresolved issues and unavailable checks explicit.

## 4. Deliver what you saw

Request a master only when in scope and the workprint reads. Use the decoded file or delivery receipt to check dimensions, rate, duration, frame count, tracks, headroom and the same risky frames. Distinguish preview, decoded samples and full playback. A peak reading cannot establish audible sync. If listening or decoding was unavailable, say what remains unchecked.

Return the requested outputs, editable project, any required attributions and a concise record of checked ranges and open issues. Never describe a proposed render or preview as an exported file.

## Instagram Reel or vertical 3D clip

- Use the requested format and runtime. For a vertical brief without a preset, start with 9:16. Compare an action-led opening with a result-led opening against the same payoff. Choose the one that reads fastest without giving away the reveal. Respect a locked opener.
- Check the first frame, beat changes and ending muted at phone size. Pace by comprehension. Keep the result readable through any continued motion and inspect the wrap for a requested loop.
- Preserve approved words, cue times and burn-in settings unless a change is requested. Keep faces, the proof and glyphs clear of destination overlays. Use conservative margins if masks are unknown. Default new copy to English unless another language is requested or the target track already establishes it. Preserve Persian shaping and literal U+200C where present.
- For a requested cover, choose a clean pose outside a transition. Check the full canvas and destination crop separately. Measure any specified subject fill from visible subject bounds, excluding glow and shadow. Respect a text-free variant.
- For requested post copy, tie the opening line to the visible result. Keep claims verifiable and use relevant tags only.

## CLI reference

Check [JOY Media CLI](../joy-media-cli/SKILL.md) and `joy-media <command> --help` for current flags and output requirements. Use project inspection and scene tools for staging, `render workprint` for proof, and `render master` with bounded delivery verification for a requested export. Use a new output path and preserve the originals.
