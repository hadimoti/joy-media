---
name: joy-film-craft
description: Make one short film end to end in JOY Media from an open brief - a launch film, title sequence, showreel, Instagram Reel, vertical Short, or 3D social clip. Use when the film is yours to make inside a JOY project.
license: Apache-2.0
---

# JOY film craft

Adapted from `make-the-film` (Apache-2.0); attribution and notices ship beside this file.

Make one film about something in the world: a creature, a person, a place, an event where things act, react and change one another. The subject comes from the brief, never from this page. There is no example scene here and nothing to copy; everything on screen, words included, belongs to that subject's world. A brief naming a container (reel, montage, demo) is answered by the one film best worth showing.

Work in three host turns, then at most two more. Every turn ends with you looking at something you made. Never poll in a loop: each JOY call returns its evidence or a terminal reason in one reply.

## 1. Say the film, inspect once

Say it in two sentences: what happens, and what is different at the end. Each moment causes the next, so the order could not be shuffled. One inspect call returns the revision, tracks, capabilities and fonts together. Decide the shot, its track and timing, and your biggest doubt now.

## 2. Source local assets, then place and stage in one edit

Before using a built-in preset or cloud stock, query the unified offline Asset Library via [joy-media-assets](../joy-media-assets/SKILL.md) (`_index/find-assets.mjs bundle|packs|search|pbr`) to pick cohesive 3D `.glb` subjects, HDRI lighting, PBR materials, film LUTs, VFX sprite sheets, music (by mood), and SFX. Inspect chosen GLBs with `joy-media scene inspect-glb` and record required attributions (`credits`) before delivery.

One placement call (imported GLB or built-in preset) frames the camera, lights the subject, selects the motion take and commits one undoable revision. A missing or failed generator means a built-in preset: record the substitution and continue. Name the exact frame index where your biggest doubt lives; it will be rendered inside the workprint.

## 3. Workprint, look, one repair

One workprint call returns the whole film - short, small, with synced sound - plus a contact sheet, seam frames, full-size text crops and the audio peak in the same reply. Look at all of it: first and last frames, both sides of every join, your proof frame, the fastest motion, the smallest text. Persian must shape correctly; keep U+200C literal.

Name what a viewer would miss or misread. Make at most one batched repair against the inspected revision and one recheck of the affected frames. A finding you cannot fix stays open in the receipt; say so. Keep what already works.

## 4. Deliver what you saw

Request the master only after the workprint reads. Read the delivery receipt once: it decodes the actual file - length, rate, frame count, audio headroom, and frames at the places you checked. Measurement is not listening; if you could not hear the sound, say so. Hand over the film with its editable project, any required asset attributions (`CC BY 4.0` / `CC BY 3.0`), and what you checked and could not. Done when the delivered file decodes in full at the right length, its sound lines up with the picture and has headroom, and what happens in the film survives in frames decoded from it.

## Instagram Reel or vertical 3D clip

Use this when the brief is a Reel, a Short, or a vertical 3D clip. Make it in the JOY project. Do not post it. JoyCode stays inside this skill and its built-in content/asset skills. It does not use Gbrain, Agent Desktop, Remotion, or a development plan.

- Frame is 9:16. Working length is 15 to 45 seconds. One idea.
- Frame 1 is the claim. Write the spoken line and the on-screen line separately. No greeting, logo, or fade from black.
- Write three hooks that are actually different. Keep the hook card to six words or fewer.
- Then one line of stake, one idea per beat, the payoff the hook promised, and a last line that echoes a word from the hook.
- On a 1080×1920 frame, leave the top bar, the bottom quarter, and the right edge clear.
- Burn captions for the body in the requested delivery language (default to English for new projects; add Persian or bilingual English/Persian only when requested or matching existing project content). When Persian text is used, keep U+200C literal.
- The caption has one hook line before "... more", one ask, and at most five hashtags. Do not invent numbers.
- For a 3D subject, name seconds, subject, camera, light, motion, and sound before the edit. The subject is in frame 1. Something visible changes by about 1.5 seconds. Move the camera. About 0.7 hard cuts per 10 seconds. One light change per story beat. Keep the subject in the middle band.
- Look at the hook frame, each beat change, and the last frame. Master as H.264/AAC, 9:16, about 30 fps, 8-bit. Take the cover from the hook frame. Hand back the project, the file, the cover, the caption, and what you could not check.

## v1.2.2 surfaces

Confirm flags with `joy-media <command> --help`. Key CLI surfaces beside the core film path:

- `joy-media assets list|import|inspect` + [joy-media-assets](../joy-media-assets/SKILL.md) (`_index/find-assets.mjs`) for local offline discovery across all 37,134 categorized assets before cloud stock.
- `joy-media agent chat|run|probe|config|provider|model|slot|models` drives the built-in Joy Agent (`run` mutates only with `--apply`; never put API keys on the command line).
- `joy-media stock auth|search|pull` uses Pexels, Pixabay, Unsplash, and Coverr (`--key-stdin`; project placement needs `--expected-revision` and `--idempotency-key`).
- `joy-media worker status|speech|upscale|denoise` runs local GPU tasks (`--consent` for speech; MIT Persian supports general/commercial use with `--asset` or preset `--name`; outputs must be new files).
- `joy-media render cover|gif|sequence|storyboard|bus` sits beside `workprint`, `master`, `headless`, and `encode` (GIF/sequence capped at 60 s, non-overwriting; storyboard writes 1–12 moments to PDF/PPTX).
- `joy-media catalog list|show`, `joy-media job start|list|show|wait|cancel`, `joy-media qc <file>`, `joy-media doctor`, `joy-media workflow list|inspect`, and `joy-media graph inspect`.
