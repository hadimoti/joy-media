import {
  CREATIVE_SKILL_BODY_IDS,
  findForbiddenCreativeSkillContent,
  type CreativeSkillBodyId,
} from './creative-skill-bodies.js';
import { JOY_CODE_OPERATION_KINDS, type JoyCodeOperationKind } from './joy-code-plan.js';

/**
 * Separately versioned creative reference examples.
 * Kept isolated from engine execution code so examples can be reviewed,
 * updated, or rolled back without altering host runtime authority.
 */
export const CREATIVE_SKILL_EXAMPLES_VERSION = 1 as const;
export const CREATIVE_SKILL_EXAMPLES_REVIEW_DATE = '2026-12-22' as const;

export const CREATIVE_SKILL_EXAMPLE_IDS = [
  'print-reveal-15s',
  'editor-pause-trim-15s',
  'folding-lamp-3d-6s',
  'multilingual-typography-suite',
] as const;

export type CreativeSkillExampleId = (typeof CREATIVE_SKILL_EXAMPLE_IDS)[number];

export interface ExampleShotBeat {
  readonly id: string;
  readonly assetId?: string;
  readonly startFrame: number;
  readonly endFrameInclusive: number;
  readonly startUs: number;
  readonly durationUs: number;
  readonly visualAction: string;
  readonly audioCue: string;
  readonly optionalCopy?: string;
  readonly evidenceNote: string;
}

export interface ExampleOpeningOption {
  readonly id: string;
  readonly label: string;
  readonly assetId: string;
  readonly hookStrategy: string;
  readonly bestWhen: string;
  readonly proofFrame: number;
}

export interface ExampleOperationSketch {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly kind: JoyCodeOperationKind;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface PrintReveal15sExample {
  readonly id: 'print-reveal-15s';
  readonly examplesVersion: typeof CREATIVE_SKILL_EXAMPLES_VERSION;
  readonly reviewDate: typeof CREATIVE_SKILL_EXAMPLES_REVIEW_DATE;
  readonly title: string;
  readonly summary: string;
  readonly format: {
    readonly width: 1080;
    readonly height: 1920;
    readonly fps: 30;
    readonly totalFrames: 450;
    readonly durationUs: 15_000_000;
  };
  readonly defaultLanguage: 'en';
  readonly baseDirection: 'ltr';
  readonly recurringDevice: string;
  readonly relatedSkillIds: readonly CreativeSkillBodyId[];
  readonly openingsComparison: readonly ExampleOpeningOption[];
  readonly shots: readonly ExampleShotBeat[];
  readonly fastestMotionFrame: 263;
  readonly proofFrame: 390;
  readonly reviewFrames: readonly number[];
  readonly audioCues: readonly string[];
  readonly mutedViewingTest: string;
  readonly sampleOperation: ExampleOperationSketch;
  readonly failureRecovery: readonly string[];
}

export interface EditorPauseTrim15sExample {
  readonly id: 'editor-pause-trim-15s';
  readonly examplesVersion: typeof CREATIVE_SKILL_EXAMPLES_VERSION;
  readonly reviewDate: typeof CREATIVE_SKILL_EXAMPLES_REVIEW_DATE;
  readonly title: string;
  readonly summary: string;
  readonly format: {
    readonly width: 1080;
    readonly height: 1920;
    readonly fps: 30;
    readonly totalFrames: 450;
    readonly durationUs: 15_000_000;
  };
  readonly defaultLanguage: 'en';
  readonly baseDirection: 'ltr';
  readonly relatedSkillIds: readonly CreativeSkillBodyId[];
  readonly beats: readonly ExampleShotBeat[];
  readonly preservedEnglishSentence: string;
  readonly optionalPersianSpokenVariant: string;
  readonly proofFrames: readonly number[];
  readonly sampleOperations: readonly ExampleOperationSketch[];
  readonly mutedViewingTest: string;
  readonly listeningCheck: string;
  readonly failureRecovery: readonly string[];
}

export interface Scene3dPlaybackModeSample {
  readonly mode: 'clamp' | 'hold' | 'loop';
  readonly behavior: string;
  readonly evaluatedSecondsByFrame: Readonly<Record<'0' | '60' | '120' | '179', number>>;
}

export interface FoldingLamp3d6sExample {
  readonly id: 'folding-lamp-3d-6s';
  readonly examplesVersion: typeof CREATIVE_SKILL_EXAMPLES_VERSION;
  readonly reviewDate: typeof CREATIVE_SKILL_EXAMPLES_REVIEW_DATE;
  readonly title: string;
  readonly summary: string;
  readonly format: {
    readonly width: 1080;
    readonly height: 1920;
    readonly fps: 30;
    readonly totalFrames: 180;
    readonly durationUs: 6_000_000;
  };
  readonly defaultLanguage: 'en';
  readonly baseDirection: 'ltr';
  readonly relatedSkillIds: readonly CreativeSkillBodyId[];
  readonly sceneSpec: {
    readonly sceneId: 'lamp';
    readonly activeCameraNodeId: 'cam-side';
    readonly animationId: 'anim-0';
    readonly takeDurationUs: 4_000_000;
    readonly playbackMode: 'clamp';
    readonly baseMovementToleranceRatio: 0.001;
  };
  readonly playbackModeComparison: readonly Scene3dPlaybackModeSample[];
  readonly beats: readonly ExampleShotBeat[];
  readonly checkFrames: readonly number[];
  readonly proofFrame: 150;
  readonly sampleOperation: ExampleOperationSketch;
  readonly optionalRtlLabelGuidance: string;
  readonly failureRecovery: readonly string[];
}

export interface MultilingualTypographyCase {
  readonly caseId: string;
  readonly label: string;
  readonly text: string;
  readonly secondaryRegion?: {
    readonly label: string;
    readonly text: string;
    readonly outputLanguage: 'en' | 'fa';
    readonly baseDirection: 'ltr' | 'rtl';
    readonly recommendedTemplateId: string;
  };
  readonly outputLanguage: 'en' | 'fa';
  readonly baseDirection: 'ltr' | 'rtl';
  readonly lockedCopy: boolean;
  readonly needsPersianWriting: boolean;
  readonly needsRtlLayout: boolean;
  readonly recommendedTemplateId: string;
  readonly layoutNotes: readonly string[];
  readonly renderChecks: readonly string[];
}

export interface MultilingualTypographySuiteExample {
  readonly id: 'multilingual-typography-suite';
  readonly examplesVersion: typeof CREATIVE_SKILL_EXAMPLES_VERSION;
  readonly reviewDate: typeof CREATIVE_SKILL_EXAMPLES_REVIEW_DATE;
  readonly title: string;
  readonly summary: string;
  readonly defaultLanguage: 'en';
  readonly baseDirection: 'ltr';
  readonly relatedSkillIds: readonly CreativeSkillBodyId[];
  readonly cases: readonly MultilingualTypographyCase[];
}

export type CreativeSkillReferenceExample =
  | PrintReveal15sExample
  | EditorPauseTrim15sExample
  | FoldingLamp3d6sExample
  | MultilingualTypographySuiteExample;

export interface CreativeSkillExampleValidationError {
  readonly exampleId: string;
  readonly field: string;
  readonly code: string;
  readonly message: string;
}

export interface CreativeSkillExamplesValidationResult {
  readonly valid: boolean;
  readonly errors: readonly CreativeSkillExampleValidationError[];
}

export const PRINT_REVEAL_15S_EXAMPLE: PrintReveal15sExample = {
  id: 'print-reveal-15s',
  examplesVersion: CREATIVE_SKILL_EXAMPLES_VERSION,
  reviewDate: CREATIVE_SKILL_EXAMPLES_REVIEW_DATE,
  title: '15-Second Vertical Print Reveal (Two Inks, Three Colors)',
  summary:
    'Proof-led 1080x1920 30 fps short using five pre-trimmed real screen-printing clips where transparent yellow and blue inks visibly overlap into green.',
  format: {
    width: 1080,
    height: 1920,
    fps: 30,
    totalFrames: 450,
    durationUs: 15_000_000,
  },
  defaultLanguage: 'en',
  baseDirection: 'ltr',
  recurringDevice: 'Small registration cross held in a consistent frame region across cuts.',
  relatedSkillIds: [
    'short-form-proof',
    'storytelling-writing',
    'motion-graphics',
    'sound-design',
    'typography-visual-design',
  ],
  openingsComparison: [
    {
      id: 'opening-a',
      label: 'Opening A · Curiosity Peek',
      assetId: 'peek',
      hookStrategy:
        'Opens mid-lift on a crisp green crescent beneath lifting paper with the registration cross visible.',
      bestWhen: 'Audience responds best to an immediate visual mystery answered by the process.',
      proofFrame: 390,
    },
    {
      id: 'opening-b',
      label: 'Opening B · Immediate Explanation',
      assetId: 'ink',
      hookStrategy:
        'Opens directly on the yellow and blue ink rollers positioned above the finished green overlap patch.',
      bestWhen: 'Audience wants the two-ink premise stated immediately with zero riddle.',
      proofFrame: 390,
    },
  ],
  shots: [
    {
      id: 'shot-0-peek',
      assetId: 'peek',
      startFrame: 0,
      endFrameInclusive: 29,
      startUs: 0,
      durationUs: 1_000_000,
      visualAction:
        'Open mid-lift showing a green crescent, paper fibers, and the registration cross.',
      audioCue: 'Dry paper peel with zero logo bumper.',
      optionalCopy: 'Where did the green come from?',
      evidenceNote:
        'Frame 0 establishes subject and visual question; opening question holds cleanly into the next shot.',
    },
    {
      id: 'shot-1-ink',
      assetId: 'ink',
      startFrame: 30,
      endFrameInclusive: 119,
      startUs: 1_000_000,
      durationUs: 3_000_000,
      visualAction: 'Follow both yellow and blue rollers left-to-right in the same frame.',
      audioCue: 'Roller contact sound bridges the cut from shot 0 into shot 1.',
      evidenceNote: 'Opening line clears before the second color pass starts.',
    },
    {
      id: 'shot-2-press',
      assetId: 'press',
      startFrame: 120,
      endFrameInclusive: 239,
      startUs: 4_000_000,
      durationUs: 4_000_000,
      visualAction:
        'Show the first ink pass and the second screen aligning onto the registration marks.',
      audioCue: 'Single crisp tap on screen contact; keep the brief alignment hesitation intact.',
      evidenceNote: 'Preserving the alignment beat makes the overlap earned rather than rushed.',
    },
    {
      id: 'shot-3-lift',
      assetId: 'lift',
      startFrame: 240,
      endFrameInclusive: 359,
      startUs: 8_000_000,
      durationUs: 4_000_000,
      visualAction:
        'Follow the real peel with no decorative wipe; overlap enters the same screen zone as the opening.',
      audioCue: 'Continuous tactile peel carrying upward into the reveal.',
      evidenceNote:
        'Fastest physical motion occurs at frame 263; real peel serves as its own transition.',
    },
    {
      id: 'shot-4-reveal',
      assetId: 'reveal',
      startFrame: 360,
      endFrameInclusive: 449,
      startUs: 12_000_000,
      durationUs: 3_000_000,
      visualAction:
        'Hold the finished print motionless with yellow, blue, and green overlap clearly distinct.',
      audioCue: 'Quiet settle with closing room-tone tail left intact.',
      optionalCopy: 'Two inks. Three colors.',
      evidenceNote:
        'Frame 390 is the proof frame; optional English caption sits in negative space outside the overlap.',
    },
  ],
  fastestMotionFrame: 263,
  proofFrame: 390,
  reviewFrames: [0, 29, 30, 119, 120, 239, 240, 263, 359, 360, 390, 449],
  audioCues: [
    'Frame 0: dry paper peel sets tactile context immediately.',
    'Frame 30: roller travel sound carries across the first cut.',
    'Frame 120-239: single alignment tap with brief quiet anticipation before contact.',
    'Frame 360-449: clean settled room tone with unclipped closing tail.',
  ],
  mutedViewingTest:
    'After one muted 15-second pass, a viewer should be able to point directly to the green overlap at frame 390 and explain that two inks created a third color.',
  sampleOperation: {
    id: 'place-0',
    dependsOn: [],
    kind: 'timeline.insertExistingAsset',
    payload: {
      compositionId: 'main',
      targetTrackId: 'v1',
      assetId: 'peek',
      startUs: 0,
      durationUs: 1_000_000,
    },
  },
  failureRecovery: [
    'If the overlap reads as gray instead of green in the real footage, switch to a verified alternate take or reframe the story around registration alignment—never recolor the proof frame.',
    'If the source is one unsplit recording rather than five pre-trimmed assets, resolve the clip and use split/trim/move operations instead of inventing a `sourceInUs` field on `timeline.insertExistingAsset`.',
  ],
};

export const EDITOR_PAUSE_TRIM_15S_EXAMPLE: EditorPauseTrim15sExample = {
  id: 'editor-pause-trim-15s',
  examplesVersion: CREATIVE_SKILL_EXAMPLES_VERSION,
  reviewDate: CREATIVE_SKILL_EXAMPLES_REVIEW_DATE,
  title: '15-Second Vertical JOY Media Pause-Trim Promo',
  summary:
    "Real editor capture demonstrating one clean pause trim that tightens hesitation while preserving the speaker's full sentence and negation.",
  format: {
    width: 1080,
    height: 1920,
    fps: 30,
    totalFrames: 450,
    durationUs: 15_000_000,
  },
  defaultLanguage: 'en',
  baseDirection: 'ltr',
  relatedSkillIds: [
    'professional-editing',
    'short-form-proof',
    'sound-design',
    'storytelling-writing',
  ],
  beats: [
    {
      id: 'beat-0-gap',
      startFrame: 0,
      endFrameInclusive: 59,
      startUs: 0,
      durationUs: 2_000_000,
      visualAction:
        'Show the speaker pausing mid-thought with the exact unwanted gap visible on the real editor waveform.',
      audioCue: 'Let the real hesitation gap be heard cleanly; zero logo intro.',
      evidenceNote: 'Viewer sees and hears the problem in the first two seconds.',
    },
    {
      id: 'beat-1-trim',
      startFrame: 60,
      endFrameInclusive: 149,
      startUs: 2_000_000,
      durationUs: 3_000_000,
      visualAction:
        'Keep the waveform anchored in frame, highlight the selected pause, and show the actual non-destructive trim closing the gap.',
      audioCue: 'One quiet tactile cue on the cut with pre-impact breathing room.',
      evidenceNote: 'Hold the trimmed state long enough for the viewer to recognize the new join.',
    },
    {
      id: 'beat-2-replay',
      startFrame: 150,
      endFrameInclusive: 299,
      startUs: 5_000_000,
      durationUs: 5_000_000,
      visualAction:
        'Replay the full tightened sentence with the original qualification and negation intact.',
      audioCue: 'Voice carries the result; keep background music well below speech.',
      optionalCopy: "It didn't save the original. It saved a copy.",
      evidenceNote: 'Audition the join on headphones and check caption legibility at phone size.',
    },
    {
      id: 'beat-3-compare',
      startFrame: 300,
      endFrameInclusive: 389,
      startUs: 10_000_000,
      durationUs: 3_000_000,
      visualAction: 'Reveal before and after timeline ranges at identical horizontal scale.',
      audioCue: 'Light steady bed supporting visual comparison.',
      evidenceNote:
        'Display measured durations only if proven by the actual recording; otherwise omit numeric readouts.',
    },
    {
      id: 'beat-4-signoff',
      startFrame: 390,
      endFrameInclusive: 449,
      startUs: 13_000_000,
      durationUs: 2_000_000,
      visualAction: 'Settle on the clean edited sentence with a brief brand sign-off.',
      audioCue: 'Let the final spoken word and tail finish without truncation.',
      evidenceNote: 'Verify final frame and closing audio tail in the decoded export.',
    },
  ],
  preservedEnglishSentence: "It didn't save the original. It saved a copy.",
  optionalPersianSpokenVariant: 'اصل فایل رو عوض نمی‌کنه. یه کپی می‌سازه.',
  proofFrames: [30, 110, 210, 330, 449],
  sampleOperations: [
    {
      id: 'split-before-gap',
      dependsOn: [],
      kind: 'timeline.splitClip',
      payload: {
        compositionId: 'main',
        trackId: 'v1',
        clipId: 'take-1',
        splitAtUs: 1_200_000,
      },
    },
    {
      id: 'trim-gap-start',
      dependsOn: ['split-before-gap'],
      kind: 'timeline.trimClip',
      payload: {
        compositionId: 'main',
        trackId: 'v1',
        clipId: 'take-1-after',
        newStartUs: 1_850_000,
        newEndUs: 6_500_000,
      },
    },
  ],
  mutedViewingTest:
    'A muted viewer watching the anchored waveform and before/after range comparison should immediately explain that one pause was cleanly removed without narration.',
  listeningCheck:
    'Audition both sides of the trimmed join on headphones to confirm zero clipped consonants, preserved "didn\'t" negation, and natural speech breath.',
  failureRecovery: [
    'If tightening removes or clips the negation ("didn\'t" or «نمی‌کنه»), restore source padding immediately or select an alternate complete take.',
    'If exact before/after durations are not measured from the real recording, show the aligned visual bars without fabricated numbers.',
  ],
};

export const FOLDING_LAMP_3D_6S_EXAMPLE: FoldingLamp3d6sExample = {
  id: 'folding-lamp-3d-6s',
  examplesVersion: CREATIVE_SKILL_EXAMPLES_VERSION,
  reviewDate: CREATIVE_SKILL_EXAMPLES_REVIEW_DATE,
  title: '6-Second 3D Folding-Lamp Mechanical Reveal',
  summary:
    'Portrait 3D product insert placing a real saved folding-lamp scene with saved camera `cam-side`, authored take `anim-0`, and `clamp` playback so the unfolding mechanism settles cleanly.',
  format: {
    width: 1080,
    height: 1920,
    fps: 30,
    totalFrames: 180,
    durationUs: 6_000_000,
  },
  defaultLanguage: 'en',
  baseDirection: 'ltr',
  relatedSkillIds: ['scene-3d-direction', 'motion-graphics', 'sound-design'],
  sceneSpec: {
    sceneId: 'lamp',
    activeCameraNodeId: 'cam-side',
    animationId: 'anim-0',
    takeDurationUs: 4_000_000,
    playbackMode: 'clamp',
    baseMovementToleranceRatio: 0.001,
  },
  playbackModeComparison: [
    {
      mode: 'clamp',
      behavior:
        'Plays the 4-second authored take once and holds the final unfolded pose from frame 120 through frame 179.',
      evaluatedSecondsByFrame: {
        '0': 0,
        '60': 2,
        '120': 4,
        '179': 4,
      },
    },
    {
      mode: 'hold',
      behavior: 'Freezes the starting folded pose at `sourceInUs` across the entire clip.',
      evaluatedSecondsByFrame: {
        '0': 0,
        '60': 0,
        '120': 0,
        '179': 0,
      },
    },
    {
      mode: 'loop',
      behavior:
        'Wraps periodically back to 0 s at frame 120; only valid for seamless cyclic takes.',
      evaluatedSecondsByFrame: {
        '0': 0,
        '60': 2,
        '120': 0,
        '179': 1.966667,
      },
    },
  ],
  beats: [
    {
      id: 'lamp-0-folded',
      startFrame: 0,
      endFrameInclusive: 11,
      startUs: 0,
      durationUs: 400_000,
      visualAction:
        'Present the folded narrow-bar silhouette and first latch release from saved side three-quarter camera `cam-side`.',
      audioCue: 'Quiet room tone before mechanical motion.',
      optionalCopy: 'A lamp this thin?',
      evidenceNote:
        'Base stays planted on frame 0 and frame 11; hinge pivot is clearly separated from the body.',
    },
    {
      id: 'lamp-1-lower-arm',
      startFrame: 12,
      endFrameInclusive: 47,
      startUs: 400_000,
      durationUs: 1_200_000,
      visualAction:
        'Lower arm unfolds smoothly around its real parent pivot while the fixed base remains motionless.',
      audioCue: 'Subtle mechanical travel without decorative swooshes.',
      evidenceNote: 'Check world-space base drift <= 0.1% of assembly height.',
    },
    {
      id: 'lamp-2-upper-arm',
      startFrame: 48,
      endFrameInclusive: 95,
      startUs: 1_600_000,
      durationUs: 1_600_000,
      visualAction:
        'Upper arm clears the lower arm with soft highlight separating front and rear graphite arms and amber pivot.',
      audioCue: 'Brief anticipation silence ahead of final latch.',
      evidenceNote:
        'Inspect fastest joint movement at frame 72 for tip clearance and zero self-intersection.',
    },
    {
      id: 'lamp-3-shade-settle',
      startFrame: 96,
      endFrameInclusive: 119,
      startUs: 3_200_000,
      durationUs: 800_000,
      visualAction:
        'Off-white matte shade settles into working angle at the end of the 4-second take.',
      audioCue: 'One quiet mechanical click aligned to contact settle.',
      evidenceNote: 'Verify take reaches 4.0 s cleanly at frame 119/120.',
    },
    {
      id: 'lamp-4-clamped-hold',
      startFrame: 120,
      endFrameInclusive: 179,
      startUs: 4_000_000,
      durationUs: 2_000_000,
      visualAction:
        'Hold the final unfolded silhouette via `playbackMode: "clamp"` with clear negative space on the left.',
      audioCue: 'Clean settle with unclipped tail.',
      evidenceNote:
        'Frame 150 and frame 179 match the exact 4.0 s end pose with zero unwanted snap-back.',
    },
  ],
  checkFrames: [0, 11, 12, 47, 48, 72, 95, 96, 119, 120, 150, 179],
  proofFrame: 150,
  sampleOperation: {
    id: 'place-lamp',
    dependsOn: [],
    kind: 'scene.placeScene',
    payload: {
      sceneId: 'lamp',
      targetTrack: 'v1',
      startUs: 0,
      durationUs: 6_000_000,
      sourceInUs: 0,
      activeCameraNodeId: 'cam-side',
      take: {
        animationId: 'anim-0',
      },
      playbackMode: 'clamp',
    },
  },
  optionalRtlLabelGuidance:
    'If a Persian lower third is explicitly requested, reserve clear space on the right by choosing an alternate saved camera or repositioning the label; never mirror the physical lamp mechanism.',
  failureRecovery: [
    'If `cam-side` or `anim-0` is absent in inspected scene facts, return `missing` or propose a clearly labeled static placement instead of fabricating a flat image warp.',
    'If other timeline clips share `sceneId: "lamp"`, never restage shared scene lighting or camera overrides without cloning through a supported transaction.',
  ],
};

export const MULTILINGUAL_TYPOGRAPHY_SUITE_EXAMPLE: MultilingualTypographySuiteExample = {
  id: 'multilingual-typography-suite',
  examplesVersion: CREATIVE_SKILL_EXAMPLES_VERSION,
  reviewDate: CREATIVE_SKILL_EXAMPLES_REVIEW_DATE,
  title: 'English Default & Opt-In Persian / Mixed-Script Typography Suite',
  summary:
    'Reference cases covering English default copy, requested Persian copy, Latin-leading Persian, English quoting Persian, Persian numbers with units, and opt-in split-region bilingual layout.',
  defaultLanguage: 'en',
  baseDirection: 'ltr',
  relatedSkillIds: ['typography-visual-design', 'fa-write', 'rtl-layout'],
  cases: [
    {
      caseId: 'english-only',
      label: 'English Default Title',
      text: 'Where did the green come from?',
      outputLanguage: 'en',
      baseDirection: 'ltr',
      lockedCopy: false,
      needsPersianWriting: false,
      needsRtlLayout: false,
      recommendedTemplateId: 'clean-title',
      layoutNotes: [
        'Default for new unspecified writing and design, even if the user wrote their instruction in Persian.',
        'Loads zero Persian writing or RTL layout guidance bytes.',
      ],
      renderChecks: [
        'Check 9:16 safe-area margins and phone-scale contrast over the opening frame.',
      ],
    },
    {
      caseId: 'persian-only',
      label: 'Requested Casual Persian Opening',
      text: 'فکر می‌کنی رنگ بعدی چیه؟',
      outputLanguage: 'fa',
      baseDirection: 'rtl',
      lockedCopy: false,
      needsPersianWriting: true,
      needsRtlLayout: true,
      recommendedTemplateId: 'rtl-editorial-title',
      layoutNotes: [
        'Loaded only because the user explicitly requested casual Persian copy.',
        'Uses Persian ک/ی, ZWNJ half-space in «می‌کنی», and natural Persian question mark «؟».',
        'Keep letter-spacing strictly at zero and animate the shaped phrase as a single unit.',
      ],
      renderChecks: [
        'Inspect rendered crop for connected glyphs, visible ZWNJ break inside «می‌کنی», and question mark at logical end (left side).',
      ],
    },
    {
      caseId: 'latin-leading-persian',
      label: 'Locked Latin-Leading Persian Caption',
      text: 'JOY Media 1.2.2 را باز کن.',
      outputLanguage: 'fa',
      baseDirection: 'rtl',
      lockedCopy: true,
      needsPersianWriting: false,
      needsRtlLayout: true,
      recommendedTemplateId: 'joy-rtl-classic',
      layoutNotes: [
        'Auto first-strong detection chooses LTR because the string starts with Latin characters; explicit RTL base direction is mandatory.',
        'Preserve `JOY Media 1.2.2` verbatim and isolate the Latin token as an embedded LTR run without rewriting the copy.',
      ],
      renderChecks: [
        'Verify `JOY Media 1.2.2` reads left-to-right on the right edge of the RTL line and the period lands on the far left.',
      ],
    },
    {
      caseId: 'english-quoting-persian',
      label: 'English Sentence Quoting a Locked Persian Word',
      text: 'In Persian, “کاغذ” means paper.',
      outputLanguage: 'en',
      baseDirection: 'ltr',
      lockedCopy: true,
      needsPersianWriting: false,
      needsRtlLayout: true,
      recommendedTemplateId: 'clean-title',
      layoutNotes: [
        'Explicit LTR base direction prevents naive Arabic-character scans from flipping the entire English sentence to RTL.',
        'Isolate “کاغذ” as an inline RTL run without triggering Persian rewriting (`fa-write` stays unloaded).',
      ],
      renderChecks: [
        'Verify English clause order remains LTR while «کاغذ» shapes cleanly inside the quotation marks.',
      ],
    },
    {
      caseId: 'persian-numbers-and-units',
      label: 'Persian Localized Percentage & Opaque Technical Token',
      text: '۱۲٫۵٪',
      secondaryRegion: {
        label: 'Opaque Technical Spec Badge (Unchanged LTR)',
        text: '4K • 30 fps',
        outputLanguage: 'en',
        baseDirection: 'ltr',
        recommendedTemplateId: 'name-role',
      },
      outputLanguage: 'fa',
      baseDirection: 'rtl',
      lockedCopy: true,
      needsPersianWriting: false,
      needsRtlLayout: true,
      recommendedTemplateId: 'rtl-name-role',
      layoutNotes: [
        'Bind the Persian decimal separator and percent sign tightly to the digits so line wrapping never splits numeral and unit.',
        'Keep opaque technical tokens like `4K • 30 fps` in intact LTR Latin digits.',
      ],
      renderChecks: [
        'Verify «۱۲٫۵٪» stays on one line with correct Persian decimal mark and zero broken glyph spacing.',
      ],
    },
    {
      caseId: 'bilingual-title-and-lower-third',
      label: 'Opt-In Split-Region Bilingual Title + Lower Third',
      text: 'Two inks. Three colors.',
      secondaryRegion: {
        label: 'Requested Persian Lower Third (Separate Region)',
        text: 'چاپ دستی با دو رنگ',
        outputLanguage: 'fa',
        baseDirection: 'rtl',
        recommendedTemplateId: 'rtl-name-role',
      },
      outputLanguage: 'en',
      baseDirection: 'ltr',
      lockedCopy: false,
      needsPersianWriting: true,
      needsRtlLayout: true,
      recommendedTemplateId: 'clean-title',
      layoutNotes: [
        'Used only when the user explicitly requests both an English headline and a Persian lower third.',
        'Keep the English headline and Persian lower third as separate editable regions with independent direction, font, safe placement, and hold timing.',
        'Leave the application shell, timeline controls, and unaffected tracks unchanged.',
      ],
      renderChecks: [
        'Inspect rendered preview and decoded export for vertical separation between headline and lower third, zero overlap with focal artwork, and intact Persian shaping.',
      ],
    },
  ],
};

export const CREATIVE_SKILL_EXAMPLES: readonly CreativeSkillReferenceExample[] = [
  PRINT_REVEAL_15S_EXAMPLE,
  EDITOR_PAUSE_TRIM_15S_EXAMPLE,
  FOLDING_LAMP_3D_6S_EXAMPLE,
  MULTILINGUAL_TYPOGRAPHY_SUITE_EXAMPLE,
] as const;

export const CREATIVE_SKILL_EXAMPLE_MAP: Readonly<
  Record<CreativeSkillExampleId, CreativeSkillReferenceExample>
> = {
  'print-reveal-15s': PRINT_REVEAL_15S_EXAMPLE,
  'editor-pause-trim-15s': EDITOR_PAUSE_TRIM_15S_EXAMPLE,
  'folding-lamp-3d-6s': FOLDING_LAMP_3D_6S_EXAMPLE,
  'multilingual-typography-suite': MULTILINGUAL_TYPOGRAPHY_SUITE_EXAMPLE,
};

export function getCreativeSkillExample(id: string): CreativeSkillReferenceExample | undefined {
  const trimmed = id.trim();
  if (trimmed in CREATIVE_SKILL_EXAMPLE_MAP) {
    return CREATIVE_SKILL_EXAMPLE_MAP[trimmed as CreativeSkillExampleId];
  }
  return undefined;
}

const VALID_SKILL_ID_SET: ReadonlySet<string> = new Set(CREATIVE_SKILL_BODY_IDS);
const VALID_OP_SET: ReadonlySet<string> = new Set(JOY_CODE_OPERATION_KINDS);

function collectStringsRecursive(
  value: unknown,
  path: string,
  out: { readonly field: string; readonly text: string }[],
): void {
  if (typeof value === 'string') {
    out.push({ field: path, text: value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectStringsRecursive(item, `${path}[${index}]`, out));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      collectStringsRecursive(nested, path.length > 0 ? `${path}.${key}` : key, out);
    }
  }
}

export function validateCreativeSkillExamples(
  examples: readonly CreativeSkillReferenceExample[] = CREATIVE_SKILL_EXAMPLES,
): CreativeSkillExamplesValidationResult {
  const errors: CreativeSkillExampleValidationError[] = [];
  const seenIds = new Set<string>();

  for (const example of examples) {
    if (seenIds.has(example.id)) {
      errors.push({
        exampleId: example.id,
        field: 'id',
        code: 'DUPLICATE_EXAMPLE_ID',
        message: `Duplicate example id "${example.id}".`,
      });
    }
    seenIds.add(example.id);

    if (example.examplesVersion !== CREATIVE_SKILL_EXAMPLES_VERSION) {
      errors.push({
        exampleId: example.id,
        field: 'examplesVersion',
        code: 'INVALID_EXAMPLES_VERSION',
        message: `Example "${example.id}" version must match ${CREATIVE_SKILL_EXAMPLES_VERSION}.`,
      });
    }

    for (const skillId of example.relatedSkillIds) {
      if (!VALID_SKILL_ID_SET.has(skillId)) {
        errors.push({
          exampleId: example.id,
          field: 'relatedSkillIds',
          code: 'UNKNOWN_SKILL_ID',
          message: `Related skill id "${skillId}" is not in CREATIVE_SKILL_BODY_IDS.`,
        });
      }
    }

    const opSketches: ExampleOperationSketch[] = [];
    if ('sampleOperation' in example) {
      opSketches.push(example.sampleOperation);
    }
    if ('sampleOperations' in example) {
      opSketches.push(...example.sampleOperations);
    }
    for (const sketch of opSketches) {
      if (!VALID_OP_SET.has(sketch.kind)) {
        errors.push({
          exampleId: example.id,
          field: 'sampleOperation.kind',
          code: 'UNKNOWN_OPERATION_KIND',
          message: `Sample operation kind "${sketch.kind}" is not in JOY_CODE_OPERATION_KINDS.`,
        });
      }
    }

    const strings: { readonly field: string; readonly text: string }[] = [];
    collectStringsRecursive(example, '', strings);
    for (const entry of strings) {
      for (const finding of findForbiddenCreativeSkillContent(entry.text)) {
        errors.push({
          exampleId: example.id,
          field: entry.field,
          code: finding.code,
          message: finding.message,
        });
      }
    }
  }

  for (const requiredId of CREATIVE_SKILL_EXAMPLE_IDS) {
    if (!seenIds.has(requiredId)) {
      errors.push({
        exampleId: requiredId,
        field: 'id',
        code: 'MISSING_EXAMPLE_ID',
        message: `Missing required creative skill example "${requiredId}".`,
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
