---
name: joy-code-cuts-and-motion
description: Use when a user asks for a scoped rough cut, a transition at an existing junction, or bounded motion on an identified object.
---

# Cuts and Motion

1. Resolve selected clip IDs, source ranges, track, time base, actual junction and the duration of both adjacent clips. Resolve an existing object and supported property before proposing keyframes.
2. Check runtime availability for `build-rough-cut` and `motion-and-transition-polish`. For a direct transition, use only a live preset that lists `transition.addAtJunction`. Verify aliases against the catalog (`dissolve` → `gl:fade`, `wipe` → `gl:wipeLeft`, `slide` → `gl:Directional`).
3. Treat `joy:dipToBlack` as an editor catalog item: the current Joy Code preset lookup does not expose a runnable operation for it. The design's 8–12 frame Chapter Break is a design target until the host lists it as runnable. For a proposed dissolve, target 6–10 frames at 30 fps, convert through the actual project frame rate, and keep duration within both source clips and the compiler's bounds. Keep a straight cut if the transition does not fit.
4. Use `transition.addAtJunction` for a verified adjacent pair. Use `motion.setKeyframe` only for host-supported bindings and values. Product Focus (scale 0.98→1.00 over 280 ms) is a design target; do not claim a motion preset can execute it. When a transition or cut needs accompanying sound design (whoosh, riser, hit, or B-roll), follow `joy-code-asset-discovery` and query `library` with `category-sfx`, `category-music`, or `category-clips` before cloud stock.
5. Play the join at speed and step the last clear outgoing frame, peak overlap and first clear incoming frame. Follow a gesture or edge across the cut. Check direction, speed, gaps, duplicated images, clipped words, clip bounds and track. If a cue is requested, align the audible attack to contact, compensating for lead-in. Check the tail. Report unavailable checks, recheck revision and stage one scoped edit for approval.
