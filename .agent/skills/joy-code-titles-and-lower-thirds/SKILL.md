---
name: joy-code-titles-and-lower-thirds
description: Use when a user asks for an opener, title, quote, speaker name and role, lower third, or end slate.
---

# Titles and Lower Thirds

1. Resolve the target interval, exact supplied copy, language, frame size and caption area. Ask one focused question if copy, target or timing is ambiguous enough to change the edit.
2. Read the live `presets` context and choose a native text-template ID. Useful defaults are `clean-title` for a concise LTR opener, `rtl-editorial-title` for RTL, `name-role` for an LTR lower third and `rtl-name-role` for an RTL lower third. The RTL templates use `Vazirmatn Variable` and logical start alignment. When pairing a title or lower third with icons, badges, or backdrop plates, follow `joy-code-asset-discovery` and search local `library` (`category-icon`, `category-ui`, `category-background`) before cloud stock.
3. Use `text.insertTemplate` for new copy with the exact requested interval. Use `text.setContent` or `text.setTemplate` only for an existing object when advertised. Check availability of `title-and-caption-polish` and RTL readback independently. These design targets do not override stored template styles.
   - Editorial Opener: 72 px at 1080 px frame height, warm white, one brief phrase and 10% side inset.
   - Speaker Name and Role: 48 px name, 31 px role, restrained amber and 8% side inset.
4. Inspect the first full read, longest line, worst contrast and last readable frame at destination size. Check actual letter edges against the safe area, faces, subtitles and the action. If lettering on a moving surface disappears mid-word, end the phrase before occlusion or move the block within scope. Preserve locked text and timing. Mark unverified shaping or line breaks explicitly.
5. Stage one scoped change for approval. Recheck the project revision before approval and report the exact template ID, copy and interval.

**Design-only targets:** `Product Reveal` refers to the existing content-template ID `joy.product-card`, but Joy Code's `text.insertTemplate` accepts IDs from the text-template catalog. It does not execute that content template. A 280 ms reveal is also a design target until supported keyframe timing and preview evidence are available.
