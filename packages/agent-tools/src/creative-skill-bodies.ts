import { JOY_CODE_OPERATION_KINDS, type JoyCodeOperationKind } from './joy-code-plan.js';

export const CREATIVE_SKILL_BODIES_VERSION = 1 as const;
export const CREATIVE_SKILL_BODIES_REVIEW_DATE = '2026-12-28' as const;
export const CREATIVE_SKILL_COMPACT_CARD_MAX_BYTES = 380 as const;

export const CREATIVE_SKILL_BODY_IDS = [
  'creative-direction',
  'storytelling-writing',
  'short-form-proof',
  'professional-editing',
  'motion-graphics',
  'sound-design',
  'typography-visual-design',
  'fa-write',
  'rtl-layout',
  'scene-3d-direction',
] as const;

export type CreativeSkillBodyId = (typeof CREATIVE_SKILL_BODY_IDS)[number];

export const LEGACY_JOY_CODE_GUIDE_IDS = [
  'joy-code-speech-subtitles',
  'joy-code-caption-styling',
  'joy-code-titles-and-lower-thirds',
  'joy-code-cuts-and-motion',
  'joy-code-look-and-effects',
  'joy-code-format-and-delivery',
  'joy-code-asset-discovery',
] as const;

export type LegacyJoyCodeGuideId = (typeof LEGACY_JOY_CODE_GUIDE_IDS)[number];

export type CreativeSkillBodyLookupId = CreativeSkillBodyId | LegacyJoyCodeGuideId;

export const LEGACY_JOY_CODE_GUIDE_ALIASES: Readonly<
  Record<LegacyJoyCodeGuideId, CreativeSkillBodyId>
> = {
  'joy-code-speech-subtitles': 'professional-editing',
  'joy-code-caption-styling': 'typography-visual-design',
  'joy-code-titles-and-lower-thirds': 'typography-visual-design',
  'joy-code-cuts-and-motion': 'motion-graphics',
  'joy-code-look-and-effects': 'creative-direction',
  'joy-code-format-and-delivery': 'short-form-proof',
  'joy-code-asset-discovery': 'creative-direction',
};

export type SkillBodyBudgetTier = 'compact' | 'standard';

export interface CreativeSkillBodyExample {
  readonly scenario: string;
  readonly choice: string;
  readonly proofCheck: string;
  readonly referenceExampleId?: string;
}

export interface CreativeSkillBody {
  readonly id: CreativeSkillBodyId;
  readonly version: 1;
  readonly reviewDate: typeof CREATIVE_SKILL_BODIES_REVIEW_DATE;
  readonly title: string;
  readonly purpose: string;
  readonly activationConditions: readonly string[];
  readonly requiredInputs: readonly string[];
  readonly projectEvidence: readonly string[];
  readonly compactCard: string;
  readonly techniques: readonly string[];
  readonly decisionCriteria: readonly string[];
  readonly example: CreativeSkillBodyExample;
  readonly commonMistakes: readonly string[];
  readonly recovery: readonly string[];
  readonly supportedOperations: readonly JoyCodeOperationKind[];
  readonly evaluationMethod: string;
}

export interface CreativeSkillBodyValidationError {
  readonly bodyId: string;
  readonly field: string;
  readonly code: string;
  readonly message: string;
}

export interface CreativeSkillBodiesValidationResult {
  readonly valid: boolean;
  readonly errors: readonly CreativeSkillBodyValidationError[];
}

const VALID_OPERATION_KIND_SET: ReadonlySet<string> = new Set(JOY_CODE_OPERATION_KINDS);
const VALID_BODY_ID_SET: ReadonlySet<string> = new Set(CREATIVE_SKILL_BODY_IDS);
const REVIEW_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const FORBIDDEN_CONTENT_RULES: readonly {
  readonly code: string;
  readonly pattern: RegExp;
  readonly message: string;
}[] = [
  {
    code: 'FORBIDDEN_URL',
    pattern: /\b(?:https?:\/\/|www\.)\S+/i,
    message: 'External URLs are not allowed in bundled creative skill content.',
  },
  {
    code: 'FORBIDDEN_LOCAL_PATH',
    pattern:
      /(?:file:\/\/|[A-Za-z]:\\|[A-Za-z]:\/|\\\\[A-Za-z0-9._-]+\\|\/(?:Users|home|tmp|var|etc)\/)/,
    message: 'Local filesystem paths are not allowed in bundled creative skill content.',
  },
  {
    code: 'FORBIDDEN_SECRET',
    pattern:
      /(?:\bsk-[A-Za-z0-9]{10,}\b|\bghp_[A-Za-z0-9]{10,}\b|\bAIza[0-9A-Za-z_-]{20,}\b|\bAKIA[0-9A-Z]{16}\b|Bearer\s+[A-Za-z0-9._-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/,
    message: 'Credentials or secret tokens are not allowed in bundled creative skill content.',
  },
  {
    code: 'FORBIDDEN_BILINGUAL_DEFAULT',
    pattern:
      /(?:always\s+(?:include|add|render|write|generate|use)\s+(?:both\s+)?(?:english\s+and\s+persian|persian\s+and\s+english|bilingual)|bilingual\s+by\s+default|default\s+to\s+bilingual)/i,
    message:
      'Unconditional bilingual defaults are forbidden; English is default and Persian is opt-in.',
  },
  {
    code: 'FORBIDDEN_GENERIC_FLUFF',
    pattern:
      /(?:\bmake\s+it\s+cinematic\b|\bmake\s+it\s+pop\b|\bguarantee(?:d|s)?\s+viral(?:ity)?\b)/i,
    message: 'Generic fluff or virality guarantees are not allowed in creative skill content.',
  },
];

export function getUtf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function findForbiddenCreativeSkillContent(text: string): readonly {
  readonly code: string;
  readonly message: string;
}[] {
  const matches: { readonly code: string; readonly message: string }[] = [];
  for (const rule of FORBIDDEN_CONTENT_RULES) {
    if (rule.pattern.test(text)) {
      matches.push({ code: rule.code, message: rule.message });
    }
  }
  return matches;
}

export const CREATIVE_SKILL_BODIES: readonly CreativeSkillBody[] = [
  {
    id: 'creative-direction',
    version: 1,
    reviewDate: CREATIVE_SKILL_BODIES_REVIEW_DATE,
    title: 'Creative Direction & Brand Intake',
    purpose:
      'Tie one visible change to a real shot and a specific audience, using the supplied brand and destination framing.',
    activationConditions: [
      'Open-ended film, promo, or campaign request without a locked shot direction.',
      'User asks for visual direction, Look cohesion, or local asset selection before editing.',
      'Project switches destination format or brand identity and needs an explicit direction record.',
    ],
    requiredInputs: [
      'Target audience and destination aspect ratio or preset.',
      'Supplied brand assets, approved Looks, or existing project footage.',
      'Explicit target output language when different from the English default.',
    ],
    projectEvidence: [
      'Project overview, composition aspect ratio, and frame rate.',
      'Imported media inventory, local Asset Library categories, and active Living Look instances.',
      'Existing validated Creative Brief or user-supplied protected copy and brand tokens.',
    ],
    compactCard:
      'Name the audience, one visible change and the proof shot in the supplied media. Give each shot a subject, action and visible result. Keep briefs advisory. Separate locked copy and brand facts from inferred choices. Check imported assets, then local packs before stock. Default new copy to English unless another language is requested.',
    techniques: [
      'Extract brand color, typography, and visual density from supplied logos, footage, and active Living Looks instead of inventing an unrelated theme.',
      'For each beat, pair a subject and action with a visible result and a source ID or time. At the proof beat, check whether the viewer can identify the change with labels covered.',
      'Separate supplied constraints (protected copy, brand colors, locked shots) from inferred defaults so users can approve or override assumptions cleanly.',
      'Query already imported project assets first, then the local offline Asset Library by category and cohesive pack tags, checking attribution or license rules before cloud stock.',
      'Keep new creative direction in English by default; apply Persian or bilingual rules only when explicitly requested for the deliverable or already present in the targeted track.',
      'Treat ordinary filter presets and unmatched designer targets as advisory suggestions when Joy Code has no direct apply operation.',
    ],
    decisionCriteria: [
      'Does the direction specify one concrete audience, one visual change, and one verifiable proof asset?',
      'Are all brand colors, fonts, and protected phrases sourced from project materials or explicitly labeled as inferred?',
      'Do recommended local assets match orientation, duration, pack cohesion, and license constraints?',
    ],
    example: {
      scenario:
        'A printmaker supplies five vertical clips of yellow and blue ink overlapping into green and asks for a 15-second launch direction.',
      choice:
        'Anchor the visual direction on the physical paper texture, high-contrast ink colors, and the recurring registration cross, targeting viewers who assume three inks were used.',
      proofCheck:
        'Confirm the overlap frame visibly shows yellow, blue, and green together before locking the shot plan.',
      referenceExampleId: 'print-reveal-15s',
    },
    commonMistakes: [
      'Inventing brand colors or slogans that contradict supplied footage or logos.',
      'Starting edits before agreeing on the proof asset and destination framing.',
      'Defaulting to bilingual copy when the user did not ask for two languages.',
      'Reaching for cloud stock before checking imported media and local offline asset packs.',
    ],
    recovery: [
      'If no brand guide is supplied, derive a neutral palette from the dominant subject footage and mark every inferred choice for user approval.',
      'If the intended proof is absent, mark it missing. Offer a shot the footage supports or specify the missing view. A planned shot is not observed evidence.',
    ],
    supportedOperations: [],
    evaluationMethod:
      'Verify the resulting direction records audience, destination, single visible change, proof asset ID, protected copy, target output language, and explicit separation of supplied vs inferred choices with zero unauthorized timeline mutations.',
  },
  {
    id: 'storytelling-writing',
    version: 1,
    reviewDate: CREATIVE_SKILL_BODIES_REVIEW_DATE,
    title: 'Storytelling, Hooks & Grounded Copywriting',
    purpose:
      'Write proof-first hooks, natural spoken lines, product copy, and clear explanations grounded strictly in observable footage and verified facts.',
    activationConditions: [
      'Drafting or tightening title copy, opening questions, voiceover scripts, or explainer beats.',
      'Rewriting product or educational lines to match actual captured footage and measured facts.',
    ],
    requiredInputs: [
      'Target audience, desired register, and target output language (English default).',
      'Reviewed footage summary or transcript showing what actually happens on screen.',
      'Protected brand names, quoted phrases, and source-backed numbers or claims.',
    ],
    projectEvidence: [
      'Clip durations, beat timestamps, and verified proof frame descriptions.',
      'Transcript segments with speaker intent and negations intact.',
      'Supplied product facts, units, and baselines for any numeric claim.',
    ],
    compactCard:
      'Open with a proof-led question or visible change the footage answers. Keep lines short and speakable against real beats. Match each explainer phrase to one visual job: identify, compare aligned states, show action, or cite unit and source. Ban AI clichés and unverified claims. Preserve protected names and negations.',
    techniques: [
      'Start on the observable result, surprising cause, or answerable question rather than a greeting, logo slate, or abstract promise.',
      'Pair every spoken or on-screen setup with its concrete visual payoff inside the planned runtime.',
      'Map each educational phrase to a clear visual task: introductions identify the subject, comparisons show two aligned states, processes show the real action, and numbers display units, baseline, and source.',
      'Keep one persistent example across cuts in an explainer instead of switching examples mid-argument.',
      'Read lines against actual shot duration so copy fits natural speech pacing and leaves silent breathing room around reveals.',
      'Ban generic AI filler phrases ("in today\'s fast-paced world", "unlock the future", empty superlatives) and omit any metric not supported by project evidence.',
      'Preserve literal quotations, brand spellings, product versions, negations, and uncertainty qualifiers verbatim.',
    ],
    decisionCriteria: [
      'Can a viewer point to the exact frame that proves every claim made in the copy?',
      'Does each line sound natural when spoken aloud at normal cadence within its shot duration?',
      'Are all numbers paired with units and verified sources, or cleanly omitted when unproven?',
    ],
    example: {
      scenario:
        'Writing short English overlays for a 15-second vertical two-ink screen-printing reveal.',
      choice:
        'Open with the curiosity question "Where did the green come from?" and land on the concise proof line "Two inks. Three colors." once the print settles.',
      proofCheck:
        'Verify both lines read cleanly within their shot holds and that the third color is unmistakably visible on frame 390.',
      referenceExampleId: 'print-reveal-15s',
    },
    commonMistakes: [
      'Opening with throat-clearing intros or generic hype slogans instead of the visible change.',
      'Writing copy that claims savings, speedups, or visual outcomes the footage does not show.',
      'Dropping negations or qualifiers when shortening spoken sentences.',
      'Cramming essay-length copy onto a two-second vertical shot.',
    ],
    recovery: [
      'If a requested claim lacks footage or measured data, rewrite the line around the observable action or mark the claim missing for user confirmation.',
      'If copy runs longer than the shot hold, trim adjectives and filler words first rather than shrinking font size below legibility.',
    ],
    supportedOperations: ['text.insertTemplate', 'text.setContent', 'caption.setSegmentText'],
    evaluationMethod:
      'Check every authored line against footage evidence, protected tokens, negation fidelity, spoken cadence within target shot duration, and absence of unsupported claims or cliché filler.',
  },
  {
    id: 'short-form-proof',
    version: 1,
    reviewDate: CREATIVE_SKILL_BODIES_REVIEW_DATE,
    title: 'Short-Form Vertical Proof Craft',
    purpose:
      'Show the subject at the opening and let the viewer see what changed during a muted pass at the requested runtime.',
    activationConditions: [
      'Assembling or refining a 9:16 short-form vertical video, launch reel, or social proof clip.',
      'Choosing between competing opening shots or tightening pacing for handheld mobile viewing.',
    ],
    requiredInputs: [
      'Reviewed candidate shots with durations and orientation metadata.',
      'Target vertical format (typically 1080x1920 at 30 fps) and target runtime.',
      'Identified proof shot or frame demonstrating the promised change.',
    ],
    projectEvidence: [
      'Verified clip IDs, durations, and available handles at cut junctions.',
      'Observed opening frames, fastest-motion frames, and settled proof frame.',
      'Destination export preset and overlay safe-area constraints.',
    ],
    compactCard:
      'Check the opening, change and final hold muted at phone size. Make frame 0 purposeful. Follow visible action across cuts and vary pace by meaning. Let the result read before the cut and protect the audio tail. Check requested covers in the full frame and target crop. Distinguish preview from decoded export. Never promise reach.',
    techniques: [
      'Put the subject or question in the opening frame. If a brand opener is required, work it into that image where possible.',
      'Choose one proof-led opening supported by real footage—curiosity peek, immediate cause-and-effect comparison, or tactile process—and commit to it cleanly.',
      'Give comparisons time to register. Change pace when the action, question or point of view changes.',
      'Use match cuts on subject position, hand motion, or a recurring anchor (such as a registration mark) so real action carries transitions instead of decorative wipes.',
      'Time reveals to a physical action or sound cue. Keep the closing result readable through any continued motion or a requested loop seam.',
      'Play once muted at delivery size and speed. Check that the viewer can follow the change without narration or a freeze-frame.',
      'For a requested cover, choose a clean pose outside a transition. Check both the full canvas and destination crop. Measure any specified subject fill from visible subject bounds, excluding shadows and glow.',
      'Leave the closing audio tail intact and never claim guaranteed reach, algorithm boosts, or virality.',
    ],
    decisionCriteria: [
      'Can a first-time viewer explain the change after one muted pass at the requested runtime?',
      'Does the opening promise match a concrete, unobstructed proof frame near the end?',
      'Are all cuts motivated by visual progression or sound rather than mechanical fast-cutting?',
    ],
    example: {
      scenario:
        'Choosing between two verified openings for a 15-second 1080x1920 30 fps print-reveal short.',
      choice:
        'Test Opening A (green crescent under lifting paper for curiosity) against Opening B (yellow and blue rollers above the finished green patch for immediate explanation) while holding the middle assembly and proof frame 390 fixed.',
      proofCheck:
        'Inspect seam frames 0, 29, 30, 119, 120, 239, 240, 263, 359, 360, 390, and 449, verifying muted comprehension at frame 390.',
      referenceExampleId: 'print-reveal-15s',
    },
    commonMistakes: [
      'Opening with a slow logo reveal that wastes the first two seconds.',
      'Cutting away from the finished result before the viewer can absorb it.',
      'Using flashy wipe effects when natural subject motion already bridges the cut.',
      'Assuming a single long unsplit recording can use `timeline.insertExistingAsset` with an unsupported source-in offset.',
    ],
    recovery: [
      'If the proof shot does not clearly show the promised change, switch to a verified alternate take or reframe the story around what the footage actually proves; never recolor evidence to rescue a claim.',
      'If source footage is one continuous recording, resolve existing clips and use `timeline.splitClip`, `timeline.trimClip`, and `timeline.moveClip` rather than inventing unsupported insert offsets.',
    ],
    supportedOperations: [
      'timeline.insertExistingAsset',
      'timeline.trimClip',
      'timeline.splitClip',
      'timeline.moveClip',
      'timeline.removeClip',
      'text.insertTemplate',
      'text.setContent',
      'transition.addAtJunction',
    ],
    evaluationMethod:
      'Check frame 0, both sides of each cut, fastest motion, proof and final frame. Report preview and decoded export separately, including muted clarity and any audio tail. Name unchecked items if only a plan or stills exist.',
  },
  {
    id: 'professional-editing',
    version: 1,
    reviewDate: CREATIVE_SKILL_BODIES_REVIEW_DATE,
    title: 'Professional Narrative & Speech Editing',
    purpose:
      'Cut real footage around complete spoken thoughts, preserved negations, natural pauses, match action, and non-destructive timeline continuity.',
    activationConditions: [
      'Selecting takes, tightening talking-head speech, trimming pauses, or assembling a rough cut from real recordings.',
      'Editing speech captions or retiming existing subtitle cues against reviewed transcripts.',
    ],
    requiredInputs: [
      'Real source footage metadata and verified transcript or speech intervals.',
      'Target clip IDs, track IDs, and composition timing.',
      'Reviewed speaker meaning, protected negations, and any required B-roll ranges.',
    ],
    projectEvidence: [
      'Source timestamps (respecting variable-frame-rate presentation times) and waveform gaps.',
      'Word or segment intervals linked to original source clips.',
      'Both sides of every proposed cut seam for speech, blink, and spatial checks.',
    ],
    compactCard:
      'Inspect real footage and pick complete takes over stitched fragments. Preserve speech meaning and negations ("It didn\'t save the original" / «اصل فایل رو عوض نمی‌کنه»). Cut dead hesitation but keep meaningful pauses. Match action and spatial continuity, use B-roll purposefully, and keep edits non-destructive and reversible.',
    techniques: [
      'Inspect real source takes and choose the strongest continuous complete thought over two cleaner fragments that alter cadence or intent.',
      'Preserve every negation, qualifier, and example—never drop words like "didn\'t" in "It didn\'t save the original" or «نمی‌کنه» in «اصل فایل رو عوض نمی‌کنه».',
      'Distinguish dead hesitation gaps from intentional pauses that carry emphasis, contrast, or correction; never allow blind silence removal to delete meaningful beats.',
      'Cut on verified source timestamps, accounting for variable-frame-rate footage, and audit both sides of every join for clipped consonants, mid-blink cuts, or jump glitches.',
      'Maintain match-on-action and spatial continuity across cuts so screen direction and eye-lines remain coherent.',
      'Insert B-roll only when it proves, illustrates, or clarifies the spoken point—never as filler to cover an incoherent sentence.',
      'Keep every edit non-destructive, reversible, and linked to its original source clip range.',
    ],
    decisionCriteria: [
      'Does the edited sentence preserve the exact truth value, negation, and tone of the original speaker?',
      'Are cut joins free of clipped syllables, awkward jump cuts, and lost emphasis beats?',
      'Can every trim or split be undone cleanly without destroying source range linkage?',
    ],
    example: {
      scenario:
        "Removing a distracting mid-sentence pause from a real spoken demo clip while keeping the speaker's qualification intact.",
      choice:
        'Trim only the verified hesitation gap on the waveform while preserving the full sentence "It didn\'t save the original. It saved a copy." and a brief comprehension beat before the correction.',
      proofCheck:
        'Inspect before/after waveform ranges at identical horizontal scale and audition the join with headphones to confirm no clipped consonant or lost negation.',
      referenceExampleId: 'editor-pause-trim-15s',
    },
    commonMistakes: [
      'Trimming tightly enough to chop off an opening or closing consonant or drop a negation.',
      'Auto-stripping every silence interval, making human speech sound breathless and robotic.',
      'Splicing words from unrelated takes to manufacture a claim the speaker never said.',
      'Using transitions at non-adjacent clip boundaries or without verifying clip handle length.',
    ],
    recovery: [
      'If word-level evidence is missing for an uncertain syllable, retain adjacent source padding and flag the join for human audition.',
      'If a tightened cut introduces a jarring jump, either restore the complete continuous take or bridge the join with purposeful proof B-roll.',
    ],
    supportedOperations: [
      'timeline.trimClip',
      'timeline.splitClip',
      'timeline.moveClip',
      'timeline.removeClip',
      'timeline.insertExistingAsset',
      'caption.setSegmentText',
      'caption.setSegmentTiming',
      'transition.addAtJunction',
      'transition.remove',
    ],
    evaluationMethod:
      'Check edited transcript fidelity against source meaning and negations, inspect outgoing/incoming frames at each seam, verify non-destructive reversibility, and flag human listening verification separately from waveform checks.',
  },
  {
    id: 'motion-graphics',
    version: 1,
    reviewDate: CREATIVE_SKILL_BODIES_REVIEW_DATE,
    title: 'Motion Graphics, Continuity & Data Animation',
    purpose:
      'Follow one visual anchor through the junction and verify readable holds at playback speed.',
    activationConditions: [
      'Adding bounded keyframes, transitions at real clip junctions, kinetic title reveals, or animated data/diagram callouts.',
      'Polishing motion continuity or fixing stiff, overlapping, or unreadable animated overlays.',
    ],
    requiredInputs: [
      'Resolved target visual object or clip IDs and supported keyframe property bindings.',
      'Verified clip handles and runnable transition IDs from presets.',
      'Source-tagged numeric values, units, and baselines for any chart or diagram motion.',
    ],
    projectEvidence: [
      'Project frame rate, safe-area bounds, and exact junction timestamps.',
      'Supported `motion.setKeyframe` bindings and runnable transition preset list.',
      'Fastest-motion midpoint and final settled frame screenshots.',
    ],
    compactCard:
      'Track a visible edge through each junction at playback speed, then step both sides for jumps. Match direction and speed unless the story turns. Ease by weight, stagger in reading order and hold for comprehension. Use a straight cut if handles are short. Tie diagram values to real units, baselines and sources.',
    techniques: [
      'Give every animated property a clear communication job—guiding attention, showing causality, or separating hierarchy—instead of constant restless motion.',
      'Shape velocity with deliberate easing: decelerate smoothly into resting poses, apply subtle anticipation and follow-through proportional to weight, and reserve linear motion for steady mechanical travel.',
      'Stagger multi-element entries in reading order with slight overlap so layers feel unified without colliding.',
      'Animate kinetic typography at the phrase or mask level so words remain effortlessly readable in motion.',
      'For diagrams and data graphics, lock aligned comparison baselines, bind units to values, tag every number with its real source, and label illustrative graphics clearly.',
      'Match a visible edge, gaze or gesture across a cut. Match screen direction and speed while the action continues. Use a reversal to mark a change in meaning.',
      'Play the junction at speed, then step the last clear outgoing frame, peak overlap if any and first clear incoming frame. Look for a one-frame gap, double image, clipped word or unexplained jump.',
      'Reserve explicit resting and reading hold frames after motion settles; fall back to a clean hard cut if handles or runnable transition presets are unavailable.',
    ],
    decisionCriteria: [
      'Does each keyframe or transition clarify meaning rather than distract from the footage?',
      'Is the fastest-motion frame clean, unobstructed, and followed by enough settled reading time?',
      'Are all animated data labels backed by verified project measurements with units and baseline?',
    ],
    example: {
      scenario: 'Revealing a two-part comparison title over a three-second 30 fps reveal shot.',
      choice:
        'Bring the first phrase in over 6 frames with eased deceleration, hold 24 frames, reveal the second phrase over 6 frames, and leave both settled for the final 54 frames.',
      proofCheck:
        'Inspect entry midpoint, overlap frame, settled hold start, and final frame to verify zero clipping or collision with the focal subject.',
      referenceExampleId: 'print-reveal-15s',
    },
    commonMistakes: [
      'Using linear keyframes that stop abruptly or bounce excessively on serious editorial copy.',
      'Forcing continuous camera drift or constant motion when the viewer needs stillness to compare two states.',
      'Requesting editor-only transitions like `joy:dipToBlack` through `transition.addAtJunction` without checking runnable presets.',
      'Animating decorative numbers or unlabeled charts with invented values.',
    ],
    recovery: [
      'If a requested transition ID is editor-only or clip handles are insufficient, fall back to a clean hard cut and report the exact preset limitation.',
      'If two motions compete, let the first settle before the second starts. Simplify the reveal or hold a static pose if supported controls cannot keep the phrase readable.',
    ],
    supportedOperations: [
      'motion.setKeyframe',
      'motion.removeKeyframe',
      'transition.addAtJunction',
      'transition.remove',
      'text.insertTemplate',
      'text.setTemplate',
    ],
    evaluationMethod:
      'Inspect motion entry, fastest-motion midpoint, cut junction continuity, settled hold duration, safe-area bounds, and data source accuracy on rendered frames.',
  },
  {
    id: 'sound-design',
    version: 1,
    reviewDate: CREATIVE_SKILL_BODIES_REVIEW_DATE,
    title: 'Sound Design, Rhythm & Honest Audio Checks',
    purpose:
      'Protect speech and align the audible attack of each sync cue to the visible action, then check the tail.',
    activationConditions: [
      'Planning or placing sound effects, music beds, ambience continuity, or audio lead/trail cuts (J-cuts and L-cuts).',
      'Reviewing audio timing, voice clarity, or audio-mix capability availability.',
    ],
    requiredInputs: [
      'Existing speech, ambience, music, or SFX assets from the project or local offline Asset Library.',
      'Exact visual action or cut timestamps for sound alignment.',
      'Host audio capability status (whether an audio-mix adapter is mounted or unavailable).',
    ],
    projectEvidence: [
      'Waveform intervals, speech boundaries, and measured peak or loudness readings when available.',
      'Verified audio asset durations and license/attribution metadata.',
      'Explicit distinction between measured signal checks and human listening review.',
    ],
    compactCard:
      'Protect speech and sync the audible attack to the visible event after accounting for source lead-in. Leave space before impact and keep the tail. Follow verified beats, bridge cuts with room tone or J/L-cuts. Separate measured levels from listening. If mix controls are absent, preserve source audio and report limits.',
    techniques: [
      'Prioritize spoken clarity above music and effects; keep background music tucked beneath speech and protect opening/closing consonants at edits.',
      'Choose a single memorable sound tied directly to the key physical event (paper peel, waveform click, mechanical hinge latch) and create brief quiet breathing room right before impact.',
      'For a sync cue, locate the first audible attack in the used source range. At normal speed, subtract its lead-in from the target timeline time. Check available handles and the full decay.',
      'Maintain continuous ambient room tone across dialogue cuts so edits never drop into unnatural dead silence.',
      'Use J-cuts (incoming audio leads the picture) to pull viewers smoothly into the next shot, and L-cuts (outgoing audio trails over the new picture) to connect cause and reaction.',
      'Keep measured audio metrics (peaks, clipping, silence gaps, sync offsets) strictly separate from human listening judgment (taste, natural timing, emotional balance).',
      'Search local offline Asset Library categories (`category-sfx`, `category-ambience`, `category-music`) before cloud stock and preserve source audio when no approved audio-mix adapter exists.',
    ],
    decisionCriteria: [
      'Is every spoken word intelligible without strain and free of clipped cut boundaries?',
      'Does the signature SFX reinforce one specific visible action with clean pre-impact space?',
      'Are measured technical checks reported separately from unverified human listening judgment?',
    ],
    example: {
      scenario: 'Scoring a 6-second 3D folding-lamp reveal and a 15-second pause-trim demo.',
      choice:
        'For latch contact at frame 119, a normal-speed click with three frames of lead-in starts at frame 116 at the same rate. Align its attack to contact, preserve the tail and leave room for speech.',
      proofCheck:
        'Verify sound onset aligns with the exact visual latch frame, confirm closing audio tail is not truncated, and record human headphone listening separately from meter checks.',
      referenceExampleId: 'folding-lamp-3d-6s',
    },
    commonMistakes: [
      'Piling repetitive whoosh or riser SFX onto every cut, masking the key action.',
      'Treating a passing peak-level meter check as proof that the mix sounds natural or well-paced.',
      'Promising automated loudness mixing or ducking when the host reports no audio-mix adapter.',
      "Cutting abruptly at the final frame and chopping off reverb or the speaker's final syllable.",
    ],
    recovery: [
      'If no audio-mix adapter is mounted, keep source audio intact, limit proposals to supported asset placement/trim operations, and report manual mix adjustments clearly.',
      'If a cue masks speech, reduce clutter or choose a quieter source. If onset or playback cannot be checked, report the intended sync point and mark audition pending.',
    ],
    supportedOperations: [
      'timeline.insertExistingAsset',
      'timeline.trimClip',
      'timeline.splitClip',
      'timeline.moveClip',
      'timeline.removeClip',
    ],
    evaluationMethod:
      'Confirm onset sync against target action frames, intact audio tail, ambient continuity across joins, local asset license compliance, and explicit separation of measured signal metrics vs human listening review.',
  },
  {
    id: 'typography-visual-design',
    version: 1,
    reviewDate: CREATIVE_SKILL_BODIES_REVIEW_DATE,
    title: 'Typography, Safe Areas & Visual Hierarchy',
    purpose:
      'Check the actual glyph edges over moving footage at the destination size, including the worst contrast frame and exit.',
    activationConditions: [
      'Creating or styling titles, lower thirds, end slates, product labels, or caption templates.',
      'Checking 9:16 or 16:9 safe zones, phone-scale legibility, contrast, or font selection.',
    ],
    requiredInputs: [
      'Exact supplied or approved text copy and target region language/direction.',
      'Composition aspect ratio (9:16 portrait or 16:9 landscape) and destination safe-area mask.',
      'Runnable text and caption template IDs from project presets.',
    ],
    projectEvidence: [
      'Rendered text crops at smallest phone viewing scale over actual busy background frames.',
      'Verified text template and caption template IDs currently runnable in the host.',
      'Clearance checks against faces, focal subjects, and competing caption tracks.',
    ],
    compactCard:
      'Check glyph edges at phone size on the busiest frame and through exit. Protect approved copy, timing and burn-in. Keep hierarchy clear of faces, proof and destination overlays. Move or reflow whole phrases before shrinking type. Use verified local fonts and runnable JOY templates. Flag unverified crops.',
    techniques: [
      'Establish unmistakable optical hierarchy (primary message, secondary label, quiet caption) using scale, weight, and negative space so viewers scan in one glance.',
      'Respect 9:16 and 16:9 safe areas; when platform overlay masks are unverified or dated, use conservative inner margins and flag manual overlay inspection.',
      'Test legibility at handheld phone scale: keep captions to one or two balanced lines, break around whole phrases, and shorten new copy or lengthen the hold before shrinking font size.',
      'Inspect actual glyphs including tall marks and descenders at first full read, lowest contrast and last readable frame. A centered layout box alone cannot prove optical alignment.',
      'Keep the proof area clear. If a highlight crosses a line, move the text to quiet space or use a restrained backdrop. On a rotating surface, finish the phrase before it turns edge-on.',
      'Use runnable JOY templates (`clean-title`, `name-role`, `joy-clean`, and `rtl-editorial-title`, `rtl-name-role`, `rtl-quote-focus`, `joy-rtl-classic` when Persian/RTL is requested); never pass non-runnable content-template IDs like `joy.product-card` to `text.insertTemplate`.',
      'Select from curated local JOY font families appropriate to the script (such as Vazirmatn Variable, Noto Sans Arabic, or Noto Naskh Arabic when Arabic/Persian script is present) without dumping entire font catalogs into context.',
      'Leave project-wide `caption.setBurnIn` untouched unless the user explicitly requested a burn-in delivery change.',
    ],
    decisionCriteria: [
      'Can the smallest label or caption be read comfortably at phone size over the busiest frame?',
      'Do titles, lower thirds, and captions stay inside safe margins without colliding with each other or covering faces?',
      'Are all referenced template IDs confirmed runnable in the active preset catalog?',
    ],
    example: {
      scenario:
        'Placing a concise product result caption on a 1080x1920 print-reveal hold frame without obscuring the green ink overlap.',
      choice:
        'Use `clean-title` positioned in the quiet negative space above the print inside the 9:16 safe area, keeping contrast crisp and leaving the registration cross and ink overlap fully unobstructed.',
      proofCheck:
        'Inspect a full-frame preview and phone-scale crop at frame 390 for clipping, contrast, and zero overlap with the proof region.',
      referenceExampleId: 'multilingual-typography-suite',
    },
    commonMistakes: [
      'Shrinking text to fit an overlong sentence instead of tightening the wording.',
      "Stacking two competing caption or title blocks over a speaker's face.",
      'Passing a content-template reference or unavailable preset ID into `text.insertTemplate`.',
      'Dumping the full installed font list into model context or toggling global caption burn-in during a single-track style edit.',
    ],
    recovery: [
      'If text collides, reflow at phrase boundaries or move the block within safe space. Keep approved words, cue times and burn-in intact unless explicitly asked to change them.',
      'If a requested font weight is missing in the renderer, fall back to a verified installed JOY family and inspect the rendered crop.',
    ],
    supportedOperations: [
      'text.insertTemplate',
      'text.setContent',
      'text.setTemplate',
      'caption.setTemplate',
      'caption.setBurnIn',
    ],
    evaluationMethod:
      'Verify rendered crops of the densest line and smallest text at phone scale over the busiest frame, checking safe-area margins, contrast, face clearance, and exact template runnability.',
  },
  {
    id: 'fa-write',
    version: 1,
    reviewDate: CREATIVE_SKILL_BODIES_REVIEW_DATE,
    title: 'Persian Copywriting & Script Craft (fa-write)',
    purpose:
      'Author natural Iranian Persian copy with proper register, Persian ک/ی, mandatory ZWNJ half-spaces, natural punctuation, and verbatim preservation of brands, quotes, and numbers—only when Persian output is requested.',
    activationConditions: [
      'User explicitly requests composing, rewriting, or translating copy into Persian.',
      'Editing an existing Persian text or caption track where copy changes are requested (never for English-only outputs or locked quotes).',
    ],
    requiredInputs: [
      'Requested register (conversational Iranian Persian vs formal editorial Persian).',
      'Verified visual beat or source text to express or translate.',
      'Protected brand tokens, version numbers, quotes, and numeric units to preserve verbatim.',
    ],
    projectEvidence: [
      'Target track language confirmation showing Persian writing is explicitly in scope.',
      'Existing Persian dialogue register (e.g. spoken «رو» vs formal «را») from reviewed transcripts.',
      'Shot hold duration to check Persian phrase length and reading time.',
    ],
    compactCard:
      'Load only for requested Persian writing. Match conversational vs formal Iranian Persian deliberately. Use Persian ک/ی, required ZWNJ half-spaces (می‌شود، نمی‌خواهم), and «،»/«؟». Preserve brands, quotes, and versions (JOY Media 1.2.2) verbatim. Avoid robotic literal translation; preserve negations and flag idiom for native review.',
    techniques: [
      'Choose conversational or formal Iranian Persian deliberately for the audience and stay consistent within a voice—for example conversational «سبز از کجا اومد؟» / «این مکث رو نگه دار.» versus formal «رنگ سبز از کجا آمد؟» / «را».',
      'Use standard Persian ک and ی in newly authored prose (never Arabic ك or ي), while leaving locked user-supplied code points untouched.',
      'Insert required ZWNJ half-spaces (`\\u200c`) consistently in prefixes, verb stems, and compounds such as «می‌شود», «نمی‌خواهم», «می‌سازه», «نمی‌کنه», «نیم‌فاصله», and «سه‌بعدی».',
      'Use natural Persian punctuation («،», «؟», «») and avoid awkward literal English-to-Persian calques.',
      'Preserve product names, version tokens, handles, timecodes, and locked quotes verbatim (e.g. `JOY Media 1.2.2`, `4K`, `30 fps`); format newly localized figures with bound units such as «۱۲٫۵٪» when requested.',
      'When translating, preserve negation, uncertainty, factual quantities, and emotional tone, and check that the Persian line fits the shot duration.',
      'Never load or inject Persian copy into English-only requests just because the user prompted in Persian.',
    ],
    decisionCriteria: [
      'Does the Persian read naturally to a native Iranian speaker in the intended register without literal translation artifacts?',
      'Are Persian ک/ی, ZWNJ half-spaces, punctuation, negations, and protected Latin tokens all accurate?',
      'Was Persian output explicitly requested or required by the targeted Persian block?',
    ],
    example: {
      scenario:
        'User explicitly asks for a casual Persian opening line for the vertical print reveal.',
      choice:
        'Write «فکر می‌کنی رنگ بعدی چیه؟» (preserving the ZWNJ in «می‌کنی» and natural question mark «؟») while keeping unrelated English regions untouched.',
      proofCheck:
        'Verify exact Unicode code points (Persian ک/ی and `\\u200c`), conversational register fit, and comfortable reading duration on screen.',
      referenceExampleId: 'multilingual-typography-suite',
    },
    commonMistakes: [
      'Dropping ZWNJ half-spaces («می شود» or «نمیخواهم») or mixing Arabic ك/ي into new Persian copy.',
      'Translating English idioms word-for-word into stiff robotic Persian.',
      'Altering locked brand names, version strings, or digits inside quoted tokens.',
      'Generating Persian copy merely because the prompt was written in Persian when the user asked for an English or unspecified design.',
    ],
    recovery: [
      'If a small model struggles with idiomatic Persian, offer prechecked short options or clearly labeled drafts for native review instead of inventing awkward prose.',
      'If a request conflicts between preserving a locked quote and translating it, preserve the source quote and clarify or create a separate translated region.',
    ],
    supportedOperations: ['text.insertTemplate', 'text.setContent', 'caption.setSegmentText'],
    evaluationMethod:
      'Audit Unicode characters (Persian ک/ی, ZWNJ `\\u200c`, «،»/«؟»), verbatim preservation of locked tokens and negations, register consistency, and native idiom review.',
  },
  {
    id: 'rtl-layout',
    version: 1,
    reviewDate: CREATIVE_SKILL_BODIES_REVIEW_DATE,
    title: 'RTL & Mixed-Script Bidi Layout',
    purpose:
      'Set per-region direction, isolate mixed Persian and English runs cleanly, preserve joined script shaping with zero tracking, animate phrases safely, and verify rendered frames.',
    activationConditions: [
      'Placing, styling, timing, or animating any visible text block containing Persian or Arabic script, including a locked Persian quote inside an English line.',
      'Reviewing mixed Latin + Persian titles, lower thirds, or captions before export.',
    ],
    requiredInputs: [
      'Target text region or caption track content and intended base direction (`rtl` or `ltr`).',
      'Available RTL-capable templates and installed Persian-capable fonts.',
      'Preview and decoded export frame access for visual readback.',
    ],
    projectEvidence: [
      'Exact text string including embedded Latin tokens, quotes, numbers, and ZWNJ.',
      'Renderer direction handling (explicit direction vs auto first-strong heuristic).',
      'Rendered frame crops at reveal, full hold, longest line, and exit.',
    ],
    compactCard:
      'Set direction per region/track, never on the app shell. Isolate mixed runs: explicit RTL for "JOY Media 1.2.2 را باز کن." and explicit LTR for "In Persian, “کاغذ” means paper.". Keep tracking at zero on joined script. Animate shaped phrases only, never per-letter Arabic stagger or reversed strings. Verify rendered pixels.',
    techniques: [
      'Assign base direction (`rtl` or `ltr`) independently per text region or caption track; never flip the editor shell, timeline controls, logos, physical footage, or unaffected LTR tracks.',
      'Handle mixed Persian + English bidi isolation explicitly: give `JOY Media 1.2.2 را باز کن.` an explicit RTL base with the Latin product token isolated LTR, and give `In Persian, “کاغذ” means paper.` an explicit LTR base with the Persian quote isolated RTL.',
      'Keep letter-spacing / tracking strictly at zero across joined Arabic and Persian script so cursive connections never break apart.',
      'Animate fully shaped phrases or clipped masks from logical start—never apply per-letter character stagger to joined Arabic/Persian script, and never manually reverse strings.',
      'Break lines only around complete phrases; never split a joined word, ZWNJ pair, combining mark, version token, or number with its unit (`۱۲٫۵٪`).',
      'Use Persian-capable faces (Vazirmatn Variable, Noto Sans Arabic, Noto Naskh Arabic) with extra line-height headroom for tall marks and descenders, and start from verified RTL templates (`rtl-editorial-title`, `rtl-name-role`, `rtl-quote-focus`, `joy-rtl-classic`) when compatible.',
      'Do not inject raw HTML tags into caption text or invent undeclared direction fields on operations that lack them; keep project-wide `caption.setBurnIn` untouched on single-track edits.',
    ],
    decisionCriteria: [
      'Do mixed-script sentences render in exact logical reading order with punctuation anchored at the true sentence end?',
      'Are all joined Persian glyphs connected cleanly with zero tracking and intact ZWNJ spacing in the actual rendered pixels?',
      'Are unaffected English regions, footage orientation, and application shell direction completely unchanged?',
    ],
    example: {
      scenario:
        'Retiming a locked Persian caption `JOY Media 1.2.2 را باز کن.` alongside an English line `In Persian, “کاغذ” means paper.`.',
      choice:
        'Preserve both strings verbatim with zero rewriting, require explicit RTL base for the Latin-leading Persian caption and explicit LTR base for the English sentence quoting Persian, and verify both in rendered frame crops.',
      proofCheck:
        'Inspect rendered preview and decoded export crops for joined shaping, intact version token `1.2.2`, period placement, zero tracking, and unchanged surrounding tracks.',
      referenceExampleId: 'multilingual-typography-suite',
    },
    commonMistakes: [
      'Relying on naive "contains any Arabic character" detection, which wrongly flips `In Persian, “کاغذ” means paper.` to RTL.',
      'Relying on auto first-strong direction for `JOY Media 1.2.2 را باز کن.`, which wrongly sets LTR because the sentence starts with Latin characters.',
      'Applying positive letter-spacing or per-letter entrance stagger to Persian text, detaching cursive glyphs.',
      'Treating SRT/VTT/ASS string round-trips or simple per-character bitmap fallbacks as proof of complex-script glyph shaping.',
    ],
    recovery: [
      'If a renderer or proposal schema cannot express mixed-run isolation cleanly, split into two aligned independently editable regions when layout permits, or preserve the copy and route explicit direction setup to the native Inspector.',
      'If production rendered readback is unavailable, mark RTL visual verification explicitly unchecked instead of claiming parity.',
    ],
    supportedOperations: [
      'text.insertTemplate',
      'text.setContent',
      'text.setTemplate',
      'caption.setSegmentText',
      'caption.setSegmentTiming',
      'caption.setTemplate',
    ],
    evaluationMethod:
      'Inspect actual production preview and decoded final export frames (reveal midpoint, full hold, longest line, and exit) for glyph joining, ZWNJ, mixed bidi order, punctuation, descenders, and safe-area clearance; recheck after project reopen.',
  },
  {
    id: 'scene-3d-direction',
    version: 1,
    reviewDate: CREATIVE_SKILL_BODIES_REVIEW_DATE,
    title: '3D Scene Staging, Takes & Mechanical Direction',
    purpose:
      'Inspect saved scene facts and choose a camera that makes the defining silhouette or mechanism clear without labels.',
    activationConditions: [
      'Placing, framing, or reviewing a saved 3D scene, GLB product reveal, or preset 3D insert on the timeline.',
      'Selecting saved cameras, animation takes, or `clamp`/`hold`/`loop` playback timing for a 3D clip.',
    ],
    requiredInputs: [
      'Read-only scene facts: saved `sceneId`, node hierarchy, pivots, extents, cameras, animation takes, and durations.',
      'Existing timeline clips referencing the same `sceneId` to protect shared instances.',
      'Target clip timing (`startUs`, `durationUs`, `sourceInUs`) and composition aspect ratio.',
    ],
    projectEvidence: [
      'Inspected camera IDs, FOV, and framing negative space for optional labels.',
      'Animation take duration vs clip duration and evaluated poses at key frames.',
      'Viewport and decoded export comparison checking base grounding, hinge pins, materials, and occlusion.',
    ],
    compactCard:
      'Inspect hierarchy, scale, cameras, takes and shared uses, then check the silhouette without labels. Keep the defining feature clear at the tightest crop. Use clamp to finish and hold, hold to freeze start, loop for seamless repeats. Check pivots, grounding and occlusion. Use saved views, never flat warps or invented rigging.',
    techniques: [
      'Inspect the real saved 3D scene hierarchy, real-world extents, parent pivots, saved camera IDs, focal length/FOV, animation track IDs, and durations before proposing placement.',
      'Identify the contour or working part that makes this subject recognizable. Choose a saved view that separates it from the background and leaves space for requested copy. Motivate a camera move by what it reveals.',
      'At the reveal, tightest crop and peak overlap, check the silhouette without relying on labels. A rim highlight around a featureless face cannot explain a mechanism. A detail shot needs a recognizable landmark.',
      'Match `playbackMode` deliberately to clip vs take duration: `clamp` plays the take to completion and holds the final pose, `hold` freezes the starting pose at `sourceInUs`, and `loop` repeats periodically (valid only when wrap pose and velocity match cleanly).',
      'Verify physical grounding and articulated motion directly: confirm the fixed base stays planted (for rigid fixtures, target world-space base drift <= 0.1% of assembly height) and check hinge pins and tip clearance at fastest motion.',
      'Verify lighting and material contrast keep overlapping parts readable (e.g., matte shade vs darker body and legible pivot highlight) without decorative effects hiding the mechanism.',
      'Treat projected 2D bounding-box overlap as a review flag rather than collision proof; inspect actual rendered poses for occlusion and self-intersection.',
      'Enumerate every timeline clip referencing the same `sceneId` before modifying camera or lighting so one instance edit never restages locked shared shots.',
      'Never substitute a flat image warp or generic pedestal for a named 3D GLB take, and never promise unsupported mesh editing, procedural rigging, cloth, or path tracing.',
    ],
    decisionCriteria: [
      'Do the chosen `sceneId`, `activeCameraNodeId`, and `take.animationId` exist in the inspected scene facts?',
      'Does `playbackMode` produce the intended pose at start, midpoint, take end, and final clip frame?',
      'Are base grounding, hinge readability, material separation, and shared-scene isolation all verified?',
    ],
    example: {
      scenario:
        'Staging a 6-second vertical product insert of a saved 3D folding lamp whose unfolding take `anim-0` lasts 4 seconds.',
      choice:
        'Use `scene.placeScene` with `sceneId: "lamp"`, saved camera `cam-side`, take `anim-0`, and `playbackMode: "clamp"` so the lamp unfolds over frames 0-119 and settles motionless across frames 120-179.',
      proofCheck:
        'Verify frames 0, 11, 12, 47, 48, 72, 95, 96, 119, 120, 150, and 179 in viewport and decoded output. Confirm base contact, hinge clearance and the same end pose at frames 120 and 179.',
      referenceExampleId: 'folding-lamp-3d-6s',
    },
    commonMistakes: [
      'Using `hold` expecting the take to finish and pause at the end—`hold` actually freezes frame 0 at `sourceInUs`.',
      'Using `loop` on a finite one-way reveal, causing an abrupt snap back to the folded pose mid-hold.',
      'Overriding shared scene lighting or camera properties without checking other clips bound to the same `sceneId`.',
      'Mirroring a mechanical 3D scene to fit an RTL label instead of selecting an alternate saved camera or moving the label.',
      'Inventing unsupported rigging, sculpting, or arbitrary file-import operations not exposed by the host.',
    ],
    recovery: [
      'If the outline collapses or a joint disappears, compare another saved angle at the same pose. For a lamp, keep the shade edge clear of the hinge. Recheck the intended crop before accepting it.',
      'If the view or take is missing, report the limitation or offer a labeled static placement. If only bounds are available, leave visual verification pending.',
      'If a scene is shared across locked clips, select an existing saved camera on the target placement or clone via a supported transaction before changing lights.',
    ],
    supportedOperations: [
      'scene.placeScene',
      'scene.placePreset',
      'scene.importAndPlace',
      'timeline.trimClip',
      'timeline.moveClip',
    ],
    evaluationMethod:
      'Check evaluated source times across `clamp`/`hold`/`loop`, verify key motion and settling frames in both viewport and decoded export, confirm base grounding tolerance and shared-scene isolation, and test scrub/reopen/undo.',
  },
] as const;

export const CREATIVE_SKILL_BODY_MAP: Readonly<Record<CreativeSkillBodyId, CreativeSkillBody>> =
  Object.fromEntries(CREATIVE_SKILL_BODIES.map((body) => [body.id, body])) as Readonly<
    Record<CreativeSkillBodyId, CreativeSkillBody>
  >;

export function resolveCreativeSkillBodyId(id: string): CreativeSkillBodyId | undefined {
  const trimmed = id.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  let baseId = trimmed;
  let requestedVersion: number | undefined;
  const atIndex = trimmed.lastIndexOf('@');
  if (atIndex > 0) {
    const versionPart = trimmed.slice(atIndex + 1).replace(/^v/i, '');
    if (!/^\d+$/.test(versionPart)) {
      return undefined;
    }
    requestedVersion = Number(versionPart);
    baseId = trimmed.slice(0, atIndex);
  }

  let canonicalId: CreativeSkillBodyId | undefined;
  if (VALID_BODY_ID_SET.has(baseId)) {
    canonicalId = baseId as CreativeSkillBodyId;
  } else if (baseId in LEGACY_JOY_CODE_GUIDE_ALIASES) {
    canonicalId = LEGACY_JOY_CODE_GUIDE_ALIASES[baseId as LegacyJoyCodeGuideId];
  }

  if (!canonicalId) {
    return undefined;
  }

  if (
    requestedVersion !== undefined &&
    CREATIVE_SKILL_BODY_MAP[canonicalId].version !== requestedVersion
  ) {
    return undefined;
  }

  return canonicalId;
}

export function getCreativeSkillBody(id: string): CreativeSkillBody | undefined {
  const canonicalId = resolveCreativeSkillBodyId(id);
  return canonicalId ? CREATIVE_SKILL_BODY_MAP[canonicalId] : undefined;
}

export function renderSkillBodyForBudget(
  id: string,
  tier: SkillBodyBudgetTier,
): string | undefined {
  const body = getCreativeSkillBody(id);
  if (!body) {
    return undefined;
  }

  if (tier === 'compact') {
    const header = `[${body.id}@v${body.version}] `;
    const combined = `${header}${body.compactCard}`;
    if (getUtf8ByteLength(combined) <= CREATIVE_SKILL_COMPACT_CARD_MAX_BYTES) {
      return combined;
    }
    return body.compactCard;
  }

  const lines: string[] = [
    `[${body.id}@v${body.version}] ${body.title} (reviewed ${body.reviewDate})`,
    `Purpose: ${body.purpose}`,
    `Required inputs: ${body.requiredInputs.join(' | ')}`,
    `Project evidence: ${body.projectEvidence.join(' | ')}`,
    'Techniques:',
    ...body.techniques.map((item) => `- ${item}`),
    'Decision criteria:',
    ...body.decisionCriteria.map((item) => `- ${item}`),
    `Example: ${body.example.scenario} -> ${body.example.choice} (Check: ${body.example.proofCheck})`,
    'Common mistakes:',
    ...body.commonMistakes.map((item) => `- ${item}`),
    'Recovery:',
    ...body.recovery.map((item) => `- ${item}`),
    `Supported operations: ${
      body.supportedOperations.length > 0
        ? body.supportedOperations.join(', ')
        : 'none (advisory only)'
    }`,
    `Evaluation: ${body.evaluationMethod}`,
  ];

  return lines.join('\n');
}

function collectBodyTextFields(body: CreativeSkillBody): readonly {
  readonly field: string;
  readonly text: string;
}[] {
  const entries: { readonly field: string; readonly text: string }[] = [
    { field: 'title', text: body.title },
    { field: 'purpose', text: body.purpose },
    { field: 'compactCard', text: body.compactCard },
    { field: 'example.scenario', text: body.example.scenario },
    { field: 'example.choice', text: body.example.choice },
    { field: 'example.proofCheck', text: body.example.proofCheck },
    { field: 'evaluationMethod', text: body.evaluationMethod },
  ];

  const listFields: readonly [string, readonly string[]][] = [
    ['activationConditions', body.activationConditions],
    ['requiredInputs', body.requiredInputs],
    ['projectEvidence', body.projectEvidence],
    ['techniques', body.techniques],
    ['decisionCriteria', body.decisionCriteria],
    ['commonMistakes', body.commonMistakes],
    ['recovery', body.recovery],
  ];

  for (const [fieldName, values] of listFields) {
    values.forEach((value, index) => {
      entries.push({ field: `${fieldName}[${index}]`, text: value });
    });
  }

  return entries;
}

export function validateCreativeSkillBodies(
  bodies: readonly CreativeSkillBody[] = CREATIVE_SKILL_BODIES,
): CreativeSkillBodiesValidationResult {
  const errors: CreativeSkillBodyValidationError[] = [];
  const seenIds = new Set<string>();

  for (const body of bodies) {
    if (!VALID_BODY_ID_SET.has(body.id)) {
      errors.push({
        bodyId: body.id,
        field: 'id',
        code: 'UNKNOWN_BODY_ID',
        message: `Body id "${body.id}" is not in CREATIVE_SKILL_BODY_IDS.`,
      });
    }

    if (seenIds.has(body.id)) {
      errors.push({
        bodyId: body.id,
        field: 'id',
        code: 'DUPLICATE_BODY_ID',
        message: `Duplicate body id "${body.id}".`,
      });
    }
    seenIds.add(body.id);

    if (!Number.isInteger(body.version) || body.version < 1) {
      errors.push({
        bodyId: body.id,
        field: 'version',
        code: 'INVALID_VERSION',
        message: 'Body version must be a positive integer.',
      });
    }

    if (!REVIEW_DATE_PATTERN.test(body.reviewDate)) {
      errors.push({
        bodyId: body.id,
        field: 'reviewDate',
        code: 'INVALID_REVIEW_DATE',
        message: 'Body reviewDate must use YYYY-MM-DD format.',
      });
    }

    const compactBytes = getUtf8ByteLength(body.compactCard);
    if (body.compactCard.trim().length === 0) {
      errors.push({
        bodyId: body.id,
        field: 'compactCard',
        code: 'EMPTY_COMPACT_CARD',
        message: 'compactCard must be non-empty.',
      });
    } else if (compactBytes > CREATIVE_SKILL_COMPACT_CARD_MAX_BYTES) {
      errors.push({
        bodyId: body.id,
        field: 'compactCard',
        code: 'COMPACT_CARD_TOO_LARGE',
        message: `compactCard is ${compactBytes} UTF-8 bytes, exceeding limit ${CREATIVE_SKILL_COMPACT_CARD_MAX_BYTES}.`,
      });
    }

    const requiredNonEmptyLists: readonly [string, readonly string[]][] = [
      ['activationConditions', body.activationConditions],
      ['requiredInputs', body.requiredInputs],
      ['projectEvidence', body.projectEvidence],
      ['techniques', body.techniques],
      ['decisionCriteria', body.decisionCriteria],
      ['commonMistakes', body.commonMistakes],
      ['recovery', body.recovery],
    ];

    for (const [field, list] of requiredNonEmptyLists) {
      if (list.length === 0) {
        errors.push({
          bodyId: body.id,
          field,
          code: 'EMPTY_LIST',
          message: `${field} must contain at least one actionable entry.`,
        });
      }
    }

    const seenOps = new Set<string>();
    for (const op of body.supportedOperations) {
      if (!VALID_OPERATION_KIND_SET.has(op)) {
        errors.push({
          bodyId: body.id,
          field: 'supportedOperations',
          code: 'UNKNOWN_OPERATION_KIND',
          message: `Operation "${op}" is not in JOY_CODE_OPERATION_KINDS.`,
        });
      }
      if (seenOps.has(op)) {
        errors.push({
          bodyId: body.id,
          field: 'supportedOperations',
          code: 'DUPLICATE_OPERATION_KIND',
          message: `Duplicate operation "${op}" in supportedOperations.`,
        });
      }
      seenOps.add(op);
    }

    for (const entry of collectBodyTextFields(body)) {
      if (entry.text.trim().length === 0) {
        errors.push({
          bodyId: body.id,
          field: entry.field,
          code: 'EMPTY_TEXT',
          message: `${entry.field} must be non-empty.`,
        });
        continue;
      }

      for (const finding of findForbiddenCreativeSkillContent(entry.text)) {
        errors.push({
          bodyId: body.id,
          field: entry.field,
          code: finding.code,
          message: finding.message,
        });
      }
    }
  }

  for (const requiredId of CREATIVE_SKILL_BODY_IDS) {
    if (!seenIds.has(requiredId)) {
      errors.push({
        bodyId: requiredId,
        field: 'id',
        code: 'MISSING_BODY_ID',
        message: `Missing required creative skill body "${requiredId}".`,
      });
    }
  }

  for (const legacyId of LEGACY_JOY_CODE_GUIDE_IDS) {
    const targetId = LEGACY_JOY_CODE_GUIDE_ALIASES[legacyId];
    if (!VALID_BODY_ID_SET.has(targetId) || !seenIds.has(targetId)) {
      errors.push({
        bodyId: legacyId,
        field: 'aliases',
        code: 'INVALID_LEGACY_ALIAS',
        message: `Legacy alias "${legacyId}" points to unknown target "${targetId}".`,
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
