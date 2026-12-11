---
name: joy-film-craft
description: Make one short film end to end in JOY Media from an open brief - a launch film, title sequence, showreel or one-line prompt. Use when the film is yours to make inside a JOY project.
license: Apache-2.0
---

# JOY film craft

Adapted from `make-the-film` (Apache-2.0); attribution and notices ship beside this file.

Make one film about something in the world: a creature, a person, a place, an event where things act, react and change one another. The subject comes from the brief, never from this page. There is no example scene here and nothing to copy; everything on screen, words included, belongs to that subject's world. A brief naming a container (reel, montage, demo) is answered by the one film best worth showing.

Work in three host turns, then at most two more. Every turn ends with you looking at something you made. Never poll in a loop: each JOY call returns its evidence or a terminal reason in one reply.

## 1. Say the film, inspect once

Say it in two sentences: what happens, and what is different at the end. Each moment causes the next, so the order could not be shuffled. One inspect call returns the revision, tracks, capabilities and fonts together. Decide the shot, its track and timing, and your biggest doubt now.

## 2. Place and stage in one edit

One placement call (imported GLB or built-in preset) frames the camera, lights the subject, selects the motion take and commits one undoable revision. A missing or failed generator means a built-in preset: record the substitution and continue. Name the exact frame index where your biggest doubt lives; it will be rendered inside the workprint.

## 3. Workprint, look, one repair

One workprint call returns the whole film - short, small, with synced sound - plus a contact sheet, seam frames, full-size text crops and the audio peak in the same reply. Look at all of it: first and last frames, both sides of every join, your proof frame, the fastest motion, the smallest text. Persian must shape correctly; keep U+200C literal.

Name what a viewer would miss or misread. Make at most one batched repair against the inspected revision and one recheck of the affected frames. A finding you cannot fix stays open in the receipt; say so. Keep what already works.

## 4. Deliver what you saw

Request the master only after the workprint reads. Read the delivery receipt once: it decodes the actual file - length, rate, frame count, audio headroom, and frames at the places you checked. Measurement is not listening; if you could not hear the sound, say so.

Hand over the film with its editable project. Say what you checked and what you could not.

Done when the delivered file decodes in full at the right length, its sound lines up with the picture and has headroom, and what happens in the film survives in frames decoded from it.
