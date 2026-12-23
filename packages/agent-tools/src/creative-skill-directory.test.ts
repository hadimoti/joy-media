import { describe, expect, it } from 'vitest';
import {
  COMPACT_DIRECTORY_MAX_BYTES,
  CreativeSkillLifecycleCache,
  buildCompactSkillDirectory,
  buildConstrainedCreativeChoices,
  buildExactConstrainedTrimMenu,
  computeSmallModelContextBudget,
  filterModelVisibleOperationDefinitions,
  resolveConstrainedChoiceSelection,
  routeCreativeSkillRequest,
  searchSkillDirectory,
} from './creative-skill-directory.js';
import {
  FA_WRITE_ESTIMATED_GUIDE_BYTES,
  RTL_LAYOUT_ESTIMATED_GUIDE_BYTES,
  createSafeBriefSlug,
  detectFirstStrongDirection,
  inspectCopyPreservation,
  resolveCreativeLanguage,
  utf8ByteLength,
} from './creative-skill-language.js';
import { createModelVisibleJoyCodeProposalParameters } from './editor-operation-registry.js';

describe('creative-skill-directory & language routing', () => {
  it('builds a compact directory <= 600 UTF-8 bytes covering all bodies and recipes', () => {
    const dir = buildCompactSkillDirectory();
    expect(dir.entries.length).toBeGreaterThanOrEqual(19);
    expect(dir.compactBytes).toBeLessThanOrEqual(COMPACT_DIRECTORY_MAX_BYTES);
    expect(dir.compactText).toContain('creative-direction');
    expect(dir.compactText).toContain('scene-3d-direction');
    expect(dir.compactText).toContain('fa-write');
    expect(dir.compactText).toContain('rtl-layout');
    expect(dir.compactText).toContain('creative-brief');
    // Unavailable recipes in default runtime (e.g., audio-balance) stay discoverable with *
    const audioBalance = dir.entries.find((e) => e.id === 'audio-balance');
    expect(audioBalance?.availability).toBe('unsupported');
    expect(dir.compactText).toContain('audio-balance*');
  });

  it('routes ordinary conversation and coding questions with zero editing skills and zero operations', () => {
    const decision = routeCreativeSkillRequest({ prompt: 'Explain this code' });
    expect(decision.taskCategory).toBe('conversation');
    expect(decision.activateEditingSkills).toBe(false);
    expect(decision.activeSkillIds).toEqual([]);
    expect(decision.allowedOperationKinds).toEqual([]);
    expect(decision.activeSkillBodyText).toBeUndefined();
    expect(decision.compactDirectoryText).toBeUndefined();
    expect(decision.language.estimatedExtraGuideBytes).toBe(0);
  });

  it('routes simple trim to narrow timeline.trimClip scope with zero heavy creative skill bodies', () => {
    const enTrim = routeCreativeSkillRequest({ prompt: 'Trim this clip by two seconds.' });
    expect(enTrim.taskCategory).toBe('direct-edit');
    expect(enTrim.activateEditingSkills).toBe(false);
    expect(enTrim.activeSkillIds).toEqual([]);
    expect(enTrim.allowedOperationKinds).toEqual(['timeline.trimClip']);
    expect(enTrim.activeSkillBodyText).toBeUndefined();
    expect(enTrim.language.estimatedExtraGuideBytes).toBe(0);

    // Trim schema is dramatically smaller than full 19-op schema
    const fullSchemaBytes = utf8ByteLength(
      JSON.stringify(createModelVisibleJoyCodeProposalParameters()),
    );
    const trimDefs = filterModelVisibleOperationDefinitions(enTrim.allowedOperationKinds);
    const trimSchemaBytes = utf8ByteLength(
      JSON.stringify(createModelVisibleJoyCodeProposalParameters(trimDefs)),
    );
    expect(trimSchemaBytes).toBeLessThan(fullSchemaBytes * 0.15);

    // Persian instruction for a non-text trim also loads ZERO Persian writing/RTL overhead!
    const faTrim = routeCreativeSkillRequest({ prompt: 'این کلیپ رو ۲ ثانیه کوتاه کن' });
    expect(faTrim.taskCategory).toBe('direct-edit');
    expect(faTrim.allowedOperationKinds).toEqual(['timeline.trimClip']);
    expect(faTrim.language.instructionLanguage).toBe('fa');
    expect(faTrim.language.outputLanguage).toBe('en');
    expect(faTrim.language.requiredSkillBodyIds).toEqual([]);
    expect(faTrim.language.estimatedExtraGuideBytes).toBe(0);
  });

  it('enforces English default across all 10 language-routing cases without forced bilingualism', () => {
    // 1. Persian prompt requesting unspecified reel -> English default, 0 Persian guide bytes
    const faPromptUnspecified = resolveCreativeLanguage({
      prompt: 'یه ریلز ۱۵ ثانیه‌ای برای معرفی محصول بساز',
    });
    expect(faPromptUnspecified.instructionLanguage).toBe('fa');
    expect(faPromptUnspecified.outputLanguage).toBe('en');
    expect(faPromptUnspecified.requiredSkillBodyIds).toEqual([]);
    expect(faPromptUnspecified.estimatedExtraGuideBytes).toBe(0);

    // 2. Persian prompt explicitly requesting English -> English, 0 Persian guide bytes
    const faPromptEn = resolveCreativeLanguage({
      prompt: 'یه تیتر به انگلیسی برای این ویدیو بنویس',
    });
    expect(faPromptEn.outputLanguage).toBe('en');
    expect(faPromptEn.requiredSkillBodyIds).toEqual([]);

    // 3. English prompt requesting casual Persian opening -> fa-write + rtl-layout
    const enPromptFa = resolveCreativeLanguage({
      prompt: 'Write a casual Persian opening title for this video.',
    });
    expect(enPromptFa.instructionLanguage).toBe('en');
    expect(enPromptFa.outputLanguage).toBe('fa');
    expect(enPromptFa.baseDirection).toBe('rtl');
    expect(enPromptFa.requiredSkillBodyIds).toEqual(['fa-write', 'rtl-layout']);
    expect(enPromptFa.estimatedExtraGuideBytes).toBe(
      FA_WRITE_ESTIMATED_GUIDE_BYTES + RTL_LAYOUT_ESTIMATED_GUIDE_BYTES,
    );

    // 4. Locked Latin-leading Persian caption retiming -> rtl-layout only (NO fa-write!)
    const lockedLatinFa = resolveCreativeLanguage({
      prompt: 'Keep the Persian caption verbatim and shift it two seconds later.',
      targets: [
        {
          id: 'cap-1',
          kind: 'caption',
          trackLanguage: 'fa',
          direction: 'rtl',
          content: 'JOY Media 1.2.2 را باز کن.',
          lockedCopy: true,
          editMode: 'retime',
        },
      ],
    });
    expect(lockedLatinFa.needsPersianWriting).toBe(false);
    expect(lockedLatinFa.needsRtlLayout).toBe(true);
    expect(lockedLatinFa.targets[0]?.autoDetectedDirection).toBe('ltr');
    expect(lockedLatinFa.targets[0]?.baseDirection).toBe('rtl');
    expect(lockedLatinFa.targets[0]?.directionMismatch).toBe(true);

    // 5. English sentence quoting Persian -> LTR base, rtl-layout only, NO fa-write
    const enQuotingFa = resolveCreativeLanguage({
      prompt: 'Place this title cleanly.',
      targets: [
        {
          id: 'title-quote',
          kind: 'title',
          language: 'en',
          direction: 'ltr',
          content: 'In Persian, “کاغذ” means paper.',
          lockedCopy: true,
          editMode: 'style',
        },
      ],
    });
    expect(enQuotingFa.outputLanguage).toBe('en');
    expect(enQuotingFa.baseDirection).toBe('ltr');
    expect(enQuotingFa.needsPersianWriting).toBe(false);
    expect(enQuotingFa.needsRtlLayout).toBe(true);

    // 6. Negated translation -> never loads fa-write
    const negated = resolveCreativeLanguage({
      prompt: 'این متن رو ترجمه نکن، فقط ۲ ثانیه دیرتر شروع شه',
      targets: [
        { id: 't1', language: 'en', content: 'Two inks. Three colors.', editMode: 'retime' },
      ],
    });
    expect(negated.negatedTranslation).toBe(true);
    expect(negated.needsPersianWriting).toBe(false);
  });

  it('fixes non-ASCII brief slug collisions and verifies ZWNJ/token copy preservation', () => {
    const slugA = createSafeBriefSlug('چراغ مطالعه');
    const slugB = createSafeBriefSlug('چاپ دستی');
    expect(slugA).not.toBe(slugB);
    expect(slugA).toMatch(/^brief-[0-9a-f]{8}$/);
    expect(slugB).toMatch(/^brief-[0-9a-f]{8}$/);
    expect(createSafeBriefSlug('Folding Lamp Reveal')).toBe('folding-lamp-reveal');

    expect(detectFirstStrongDirection('JOY Media 1.2.2 را باز کن.')).toBe('ltr');
    expect(detectFirstStrongDirection('فکر می‌کنی رنگ بعدی چیه؟')).toBe('rtl');

    const ok = inspectCopyPreservation(
      'فکر می‌کنی JOY Media 1.2.2 چطور ۱۲٫۵٪ سریع‌تره؟',
      'فکر می‌کنی JOY Media 1.2.2 چطور ۱۲٫۵٪ سریع‌تره؟',
    );
    expect(ok.preserved).toBe(true);

    const brokenZwnj = inspectCopyPreservation(
      'فکر می‌کنی رنگ بعدی چیه؟',
      'فکر می کنی رنگ بعدی چیه؟',
    );
    expect(brokenZwnj.preserved).toBe(false);
    expect(brokenZwnj.issues).toContain('zwnj-dropped');
  });

  it('routes Persian subtitles, 3D product reveals, and Creative Brief to exact scoped skills', () => {
    const faSubs = routeCreativeSkillRequest({ prompt: 'Improve the Persian subtitles.' });
    expect(faSubs.taskCategory).toBe('typography');
    expect(faSubs.activeSkillIds).toContain('typography-visual-design');
    expect(faSubs.activeSkillIds).toContain('fa-write');
    expect(faSubs.activeSkillIds).toContain('rtl-layout');
    expect(faSubs.allowedOperationKinds).toEqual([
      'caption.setSegmentText',
      'caption.setSegmentTiming',
      'caption.setTemplate',
    ]);

    const scene3d = routeCreativeSkillRequest({
      prompt: 'Place the folding lamp 3D scene using cam-side and anim-0 with clamp playback.',
      has3dScenes: true,
    });
    expect(scene3d.taskCategory).toBe('scene-3d');
    expect(scene3d.activeSkillIds).toContain('scene-3d-direction');
    expect(scene3d.requiresSceneFacts).toBe(true);
    expect(scene3d.allowedOperationKinds).toContain('scene.placeScene');
    expect(scene3d.allowedOperationKinds).not.toContain('caption.setBurnIn');

    const brief = routeCreativeSkillRequest({
      prompt: 'Write a creative brief for this product video.',
    });
    expect(brief.taskCategory).toBe('creative-brief');
    expect(brief.isReadOnlyBrief).toBe(true);
    expect(brief.allowedOperationKinds).toEqual([]);
  });

  it('supports bounded LRU caching, phase eviction, and pinned decision survival', () => {
    const cache = new CreativeSkillLifecycleCache(3);
    cache.pinDecision({
      id: 'dec-1',
      kind: 'creative-decision',
      summary: 'Keep Opening A (green crescent) and warm paper palette.',
    });

    cache.loadBody('creative-direction', 'compact', 'intake');
    cache.loadBody('short-form-proof', 'compact', 'plan');
    cache.loadBody('storytelling-writing', 'compact', 'plan');
    expect(cache.size).toBe(3);

    // Loading a 4th evicts LRU ('creative-direction')
    cache.loadBody('typography-visual-design', 'compact', 'polish');
    expect(cache.size).toBe(3);
    expect(cache.activeKeys().has('creative-direction@v1:compact')).toBe(false);

    // Evicting completed 'plan' phase frees its bodies while preserving pinned decisions
    const report = cache.evictCompletedPhase('plan', ['typography-visual-design']);
    expect(report.evictedKeys).toContain('short-form-proof@v1:compact');
    expect(report.evictedKeys).toContain('storytelling-writing@v1:compact');
    expect(report.retainedKeys).toContain('typography-visual-design@v1:compact');
    expect(report.preservedDecisionCount).toBe(1);
    expect(cache.listPinnedDecisions()).toHaveLength(1);
  });

  it('computes 4K/8K budgets accurately and enforces constrained host-validated choices', () => {
    const budget4k = computeSmallModelContextBudget({
      contextWindowTokens: 4_096,
      systemInstructionBytes: 1_200,
      toolSchemaBytes: 2_600,
      skillDirectoryBytes: 480,
      skillBodyBytes: 360,
      userPromptBytes: 120,
      historyBytes: 400,
      mediaEvidenceBytes: 200,
    });
    expect(budget4k.budgetTier).toBe('compact');
    expect(budget4k.fits).toBe(true);
    expect(budget4k.recommendedMaxSkillBodies).toBe(1);
    expect(budget4k.recommendConstrainedChoices).toBe(true);

    const menu = buildConstrainedCreativeChoices(
      [
        {
          id: 'trim-2s',
          label: 'Trim 2 seconds off tail',
          summary: 'Shorten clip-1 from 10s to 8s.',
          operations: [
            {
              id: 'op-trim-1',
              dependsOn: [],
              kind: 'timeline.trimClip',
              compositionId: 'comp-1',
              trackId: 'track-1',
              clipId: 'clip-1',
              newStartUs: 0,
              newEndUs: 8_000_000,
            },
          ],
        },
        {
          id: 'out-of-scope-scene',
          label: 'Place 3D scene (must be filtered out)',
          summary: 'Disallowed in trim scope.',
          operations: [
            {
              id: 'op-scene-1',
              dependsOn: [],
              kind: 'scene.placeScene',
              sceneId: 'lamp',
              targetTrack: 'track-1',
              startUs: 0,
              durationUs: 6_000_000,
            },
          ],
        },
      ],
      ['timeline.trimClip'],
    );
    expect(menu.allowedIds).toEqual(['trim-2s']);
    expect(resolveConstrainedChoiceSelection('{"choiceId":"trim-2s"}', menu.choices).ok).toBe(true);
    expect(resolveConstrainedChoiceSelection('just delete everything', menu.choices).ok).toBe(
      false,
    );
    expect(
      resolveConstrainedChoiceSelection('{"choiceId":"out-of-scope-scene"}', menu.choices).ok,
    ).toBe(false);
  });

  it('resolves skill directory search by keyword and legacy joy-code-* alias', () => {
    const dir = buildCompactSkillDirectory();
    const aliasHits = searchSkillDirectory(dir, 'joy-code-caption-styling');
    expect(aliasHits).toHaveLength(1);
    expect(aliasHits[0]?.id).toBe('typography-visual-design');

    const threeDHits = searchSkillDirectory(dir, '3d camera lamp', 3);
    expect(threeDHits[0]?.id).toBe('scene-3d-direction');
  });

  it('preserves edit operations on everyday editor prompts, move/retime title edits, and read-only inspect (H1/L1)', () => {
    const textEdit = routeCreativeSkillRequest({ prompt: 'Change the text to Hello World' });
    expect(textEdit.taskCategory).toBe('typography');
    expect(textEdit.allowedOperationKinds).toContain('text.setContent');
    expect(textEdit.allowedOperationKinds).not.toContain('caption.setBurnIn');

    for (const motionPrompt of [
      'Fade out at the end',
      'Zoom in smoothly on the center',
      'Add a subtle opacity ramp',
    ]) {
      const decision = routeCreativeSkillRequest({ prompt: motionPrompt });
      expect(decision.taskCategory).toBe('motion');
      expect(decision.allowedOperationKinds).toContain('motion.setKeyframe');
    }

    const durationTrim = routeCreativeSkillRequest({ prompt: 'Make it 5 seconds long' });
    expect(durationTrim.taskCategory).toBe('direct-edit');
    expect(durationTrim.allowedOperationKinds).toEqual(['timeline.trimClip']);

    const hookPrompt = routeCreativeSkillRequest({ prompt: 'Write a hook for this product' });
    expect(hookPrompt.taskCategory).not.toBe('conversation');
    expect(hookPrompt.activeSkillIds).toContain('storytelling-writing');

    const retimeCue = routeCreativeSkillRequest({
      prompt: "Keep 'JOY Media 1.2.2 را باز کن.' and retime the Persian cue.",
    });
    expect(retimeCue.taskCategory).toBe('typography');
    expect(retimeCue.allowedOperationKinds).toContain('caption.setSegmentTiming');
    expect(retimeCue.allowedOperationKinds).toContain('timeline.moveClip');

    const moveTitleFa = routeCreativeSkillRequest({
      prompt: 'عنوان فارسی را ترجمه نکن. فقط دو ثانیه دیرتر بیاید.',
    });
    expect(moveTitleFa.taskCategory).toBe('typography');
    expect(moveTitleFa.allowedOperationKinds).toContain('timeline.moveClip');
    expect(moveTitleFa.allowedOperationKinds).toContain('motion.setKeyframe');
    expect(moveTitleFa.allowedOperationKinds).not.toContain('caption.setBurnIn');

    const plainTitle = routeCreativeSkillRequest({ prompt: "Title the clip 'Cut to black'" });
    expect(plainTitle.allowedOperationKinds).not.toContain('caption.setBurnIn');

    const inspectOnly = routeCreativeSkillRequest({ prompt: 'Inspect this clip' });
    expect(inspectOnly.allowedOperationKinds).toEqual([]);
    expect(inspectOnly.activeSkillIds).toEqual([]);

    const trim3d = routeCreativeSkillRequest({ prompt: 'Trim my 3D clip' });
    expect(trim3d.taskCategory).toBe('direct-edit');
    expect(trim3d.allowedOperationKinds).toEqual(['timeline.trimClip']);
    expect(trim3d.activeSkillIds).toEqual([]);
  });

  it('activates Persian writing and RTL layout on Persian SOV phrasing and split English+Persian prompts (H3)', () => {
    const sovTitle = routeCreativeSkillRequest({
      prompt: 'یک تیتر فارسی برای این ویدیو بنویس.',
      contextWindowTokens: 8_192,
    });
    expect(sovTitle.language.outputLanguage).toBe('fa');
    expect(sovTitle.language.needsPersianWriting).toBe(true);
    expect(sovTitle.language.needsRtlLayout).toBe(true);
    expect(sovTitle.activeSkillIds).toContain('fa-write');
    expect(sovTitle.activeSkillIds).toContain('rtl-layout');

    const sovCaption = routeCreativeSkillRequest({
      prompt: 'کپشن فارسی رو اصلاح کن',
      contextWindowTokens: 8_192,
    });
    expect(sovCaption.language.outputLanguage).toBe('fa');
    expect(sovCaption.language.needsPersianWriting).toBe(true);
    expect(sovCaption.language.needsRtlLayout).toBe(true);

    const splitBilingual = routeCreativeSkillRequest({
      prompt: 'English headline and a Persian lower third.',
      contextWindowTokens: 8_192,
    });
    expect(splitBilingual.language.outputLanguage).toBe('en');
    expect(splitBilingual.language.needsPersianWriting).toBe(true);
    expect(splitBilingual.language.needsRtlLayout).toBe(true);
    expect(splitBilingual.activeSkillIds).toContain('fa-write');
    expect(splitBilingual.activeSkillIds).toContain('rtl-layout');
  });

  it('activates Persian opt-in with intervening tokens while keeping Persian-instructed unspecified titles English', () => {
    const faOptIn = routeCreativeSkillRequest({ prompt: 'به فارسی یک تیتر بنویس' });
    expect(faOptIn.taskCategory).toBe('typography');
    expect(faOptIn.language.instructionLanguage).toBe('fa');
    expect(faOptIn.language.outputLanguage).toBe('fa');
    expect(faOptIn.language.needsPersianWriting).toBe(true);
    expect(faOptIn.language.needsRtlLayout).toBe(true);
    expect(faOptIn.activeSkillIds).toContain('fa-write');
    expect(faOptIn.activeSkillIds).toContain('rtl-layout');

    const faUnspecifiedTitle = routeCreativeSkillRequest({ prompt: 'برای ویدیو یک تیتر بنویس.' });
    expect(faUnspecifiedTitle.taskCategory).toBe('typography');
    expect(faUnspecifiedTitle.language.instructionLanguage).toBe('fa');
    expect(faUnspecifiedTitle.language.outputLanguage).toBe('en');
    expect(faUnspecifiedTitle.language.needsPersianWriting).toBe(false);
    expect(faUnspecifiedTitle.language.needsRtlLayout).toBe(false);
    expect(faUnspecifiedTitle.language.estimatedExtraGuideBytes).toBe(0);
    expect(faUnspecifiedTitle.activeSkillIds).not.toContain('fa-write');
    expect(faUnspecifiedTitle.activeSkillIds).not.toContain('rtl-layout');
  });

  it('gives read-only Creative Brief precedence over reel/3D, narrows EN/FA inspect & trims, and preserves compound edits', () => {
    for (const briefPrompt of [
      'Write a creative brief for a 15-second vertical reel.',
      'Write a creative brief for a product reel.',
      'Write a creative brief for a 3D folding lamp reveal.',
    ]) {
      const brief = routeCreativeSkillRequest({ prompt: briefPrompt });
      expect(brief.taskCategory).toBe('creative-brief');
      expect(brief.isReadOnlyBrief).toBe(true);
      expect(brief.allowedOperationKinds).toEqual([]);
      expect(brief.activeSkillIds).toContain('creative-direction');
    }

    const briefThenMutate = routeCreativeSkillRequest({
      prompt: 'Write a creative brief and then trim this clip by 2 seconds.',
    });
    expect(briefThenMutate.isReadOnlyBrief).toBe(false);
    expect(briefThenMutate.allowedOperationKinds).toContain('timeline.trimClip');

    for (const inspectPrompt of [
      'Inspect this clip',
      'Inspect the footage',
      'این کلیپ را بررسی کن',
      'این ویدیو را بررسی کن',
    ]) {
      const inspected = routeCreativeSkillRequest({ prompt: inspectPrompt });
      expect(inspected.allowedOperationKinds).toEqual([]);
      expect(inspected.activateEditingSkills).toBe(false);
      expect(inspected.activeSkillIds).toEqual([]);
      expect(inspected.language.estimatedExtraGuideBytes).toBe(0);
    }

    const sceneCameras = routeCreativeSkillRequest({ prompt: 'Show me the scene cameras' });
    expect(sceneCameras.allowedOperationKinds).toEqual([]);
    expect(sceneCameras.activateEditingSkills).toBe(false);
    expect(sceneCameras.activeSkillIds).toEqual([]);
    expect(sceneCameras.requiresSceneFacts).toBe(true);

    const inspectAndTitle = routeCreativeSkillRequest({
      prompt: 'Inspect this clip and add a title',
    });
    expect(inspectAndTitle.taskCategory).toBe('typography');
    expect(inspectAndTitle.activateEditingSkills).toBe(true);
    expect(inspectAndTitle.allowedOperationKinds).toContain('text.insertTemplate');
    expect(inspectAndTitle.allowedOperationKinds).toContain('text.setContent');
    expect(inspectAndTitle.allowedOperationKinds).toContain('text.setTemplate');

    const splitAndTitle = routeCreativeSkillRequest({ prompt: 'Split this clip and add a title' });
    expect(splitAndTitle.taskCategory).toBe('typography');
    expect(splitAndTitle.allowedOperationKinds).toContain('timeline.splitClip');
    expect(splitAndTitle.allowedOperationKinds).toContain('text.insertTemplate');
    expect(splitAndTitle.allowedOperationKinds).toContain('text.setContent');
    expect(splitAndTitle.allowedOperationKinds).toContain('text.setTemplate');

    for (const trimPrompt of [
      'Trim this video clip by two seconds.',
      'Trim the footage by 2 seconds.',
      'Make the selected clip two seconds shorter',
    ]) {
      const trim = routeCreativeSkillRequest({ prompt: trimPrompt });
      expect(trim.taskCategory).toBe('direct-edit');
      expect(trim.activateEditingSkills).toBe(false);
      expect(trim.activeSkillIds).toEqual([]);
      expect(trim.allowedOperationKinds).toEqual(['timeline.trimClip']);
    }

    const animatedFaCaption = routeCreativeSkillRequest({
      prompt: 'Add an animated caption in Persian',
    });
    expect(animatedFaCaption.taskCategory).toBe('typography');
    expect(animatedFaCaption.activeSkillIds).toContain('fa-write');
    expect(animatedFaCaption.activeSkillIds).toContain('rtl-layout');
    expect(animatedFaCaption.allowedOperationKinds).toContain('caption.setSegmentText');
    expect(animatedFaCaption.allowedOperationKinds).toContain('caption.setSegmentTiming');
    expect(animatedFaCaption.allowedOperationKinds).toContain('caption.setTemplate');
    expect(animatedFaCaption.allowedOperationKinds).toContain('motion.setKeyframe');
    expect(animatedFaCaption.allowedOperationKinds).not.toContain('caption.setBurnIn');

    // H2: Modifier-tolerant read-only inspect (inspect beats stock keywords, 3D, subtitles)
    for (const roPrompt of [
      'Inspect the stock footage',
      'Inspect the selected clip',
      'Inspect the 3D scene',
      'Inspect the 3D folding lamp scene',
      'Check the Persian subtitles',
    ]) {
      const ro = routeCreativeSkillRequest({ prompt: roPrompt });
      expect(ro.allowedOperationKinds).toEqual([]);
      expect(ro.activateEditingSkills).toBe(false);
      expect(ro.activeSkillIds).toEqual([]);
    }
    expect(routeCreativeSkillRequest({ prompt: 'Inspect the 3D scene' }).requiresSceneFacts).toBe(
      true,
    );
  });

  it('blocks negated clauses, read-only QC phrasings, and polite advisory prompts while supporting Persian and unambiguous constrained trims', () => {
    // Finding 1: Read-only QC phrasings, without-changing/modifying, empty-after-negation, polite advisory
    for (const readOnlyPrompt of [
      'Check for mistakes in this clip, do not add a title.',
      'Does the film have errors? Do not add a title.',
      'Find problems in the cut without modifying anything.',
      'Check if there are any mistakes in this video without changing anything.',
      'Do not add a title.',
      'Do not trim this clip.',
      'Can you tell me if I should split this clip?',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: readOnlyPrompt,
        hasTimelineClips: true,
      });
      expect(decision.allowedOperationKinds, readOnlyPrompt).toEqual([]);
    }

    // Negated edit clauses inside compound requests must NOT leak the negated op
    const titleNoTrim = routeCreativeSkillRequest({
      prompt: 'Add a title to this clip, do not trim or remove it.',
      hasTimelineClips: true,
    });
    expect(titleNoTrim.taskCategory).toBe('typography');
    expect(titleNoTrim.allowedOperationKinds).toContain('text.insertTemplate');
    expect(titleNoTrim.allowedOperationKinds).not.toContain('timeline.trimClip');
    expect(titleNoTrim.allowedOperationKinds).not.toContain('timeline.removeClip');

    const sceneNoRemove = routeCreativeSkillRequest({
      prompt: 'Place the 3D lamp scene, do not remove this clip.',
      hasTimelineClips: true,
      has3dScenes: true,
    });
    expect(sceneNoRemove.taskCategory).toBe('scene-3d');
    expect(sceneNoRemove.allowedOperationKinds).toContain('scene.placeScene');
    expect(sceneNoRemove.allowedOperationKinds).not.toContain('timeline.removeClip');

    // Finding 3: Persian constrained trim, word-number target-length rejection, and clip ID `intro`
    const clips = [
      {
        compositionId: 'root',
        trackId: 'track-0',
        clipId: 'intro',
        startUs: 0,
        durationUs: 10_000_000,
      },
      {
        compositionId: 'root',
        trackId: 'track-0',
        clipId: 'outro',
        startUs: 10_000_000,
        durationUs: 10_000_000,
      },
    ] as const;

    const faTrim = buildExactConstrainedTrimMenu({
      prompt: 'یک ثانیه از انتهای این کلیپ کوتاه کن',
      allowedOperationKinds: ['timeline.trimClip'],
      clips,
      selectedClipIds: ['intro'],
    });
    expect(faTrim.ok).toBe(true);
    if (faTrim.ok) {
      expect(faTrim.menu.allowedIds).toEqual(['trim-tail-1s']);
    }

    const toFiveSec = buildExactConstrainedTrimMenu({
      prompt: 'Trim this clip to five seconds.',
      allowedOperationKinds: ['timeline.trimClip'],
      clips,
      selectedClipIds: ['intro'],
    });
    expect(toFiveSec.ok).toBe(false);
    if (!toFiveSec.ok) {
      expect(toFiveSec.reason).toBe('invalid-duration');
    }

    const namedIntro = buildExactConstrainedTrimMenu({
      prompt: 'Trim 1 second from intro.',
      allowedOperationKinds: ['timeline.trimClip'],
      clips,
      selectedClipIds: [],
    });
    expect(namedIntro.ok).toBe(true);
    if (namedIntro.ok) {
      expect(namedIntro.menu.allowedIds).toEqual(['trim-tail-1s', 'trim-head-1s']);
    }

    // Overnight follow-up: quoted clip targets, explicit unknown clips, and first/last/intro-of-selected edges
    const clips3 = [
      ...clips,
      {
        compositionId: 'root',
        trackId: 'track-0',
        clipId: 'main',
        startUs: 20_000_000,
        durationUs: 10_000_000,
      },
    ] as const;

    const quotedOutro = buildExactConstrainedTrimMenu({
      prompt: 'Trim 1 second off the end of clip "outro".',
      allowedOperationKinds: ['timeline.trimClip'],
      clips: clips3,
      selectedClipIds: ['intro'],
    });
    expect(quotedOutro.ok).toBe(true);
    if (quotedOutro.ok) {
      expect(quotedOutro.menu.allowedIds).toEqual(['trim-tail-1s']);
      expect(quotedOutro.menu.choices[0]?.operations[0]).toMatchObject({
        clipId: 'outro',
        newStartUs: 10_000_000,
        newEndUs: 19_000_000,
      });
    }

    const quotedEndOfOutro = buildExactConstrainedTrimMenu({
      prompt: 'Trim one second from the end of "outro".',
      allowedOperationKinds: ['timeline.trimClip'],
      clips: clips3,
      selectedClipIds: ['main'],
    });
    expect(quotedEndOfOutro.ok).toBe(true);
    if (quotedEndOfOutro.ok) {
      expect(quotedEndOfOutro.menu.choices[0]?.operations[0]).toMatchObject({ clipId: 'outro' });
    }

    const missingClip = buildExactConstrainedTrimMenu({
      prompt: 'Trim one second from the end of clip missing-123.',
      allowedOperationKinds: ['timeline.trimClip'],
      clips: clips3,
      selectedClipIds: ['intro'],
    });
    expect(missingClip.ok).toBe(false);
    if (!missingClip.ok) {
      expect(missingClip.reason).toBe('ambiguous-target');
    }

    const last2s = buildExactConstrainedTrimMenu({
      prompt: 'Trim the last 2 seconds of this clip.',
      allowedOperationKinds: ['timeline.trimClip'],
      clips: clips3,
      selectedClipIds: ['main'],
    });
    expect(last2s.ok).toBe(true);
    if (last2s.ok) {
      expect(last2s.menu.allowedIds).toEqual(['trim-tail-2s']);
    }

    const firstSecond = buildExactConstrainedTrimMenu({
      prompt: 'Trim the first second off this clip.',
      allowedOperationKinds: ['timeline.trimClip'],
      clips: clips3,
      selectedClipIds: ['main'],
    });
    expect(firstSecond.ok).toBe(true);
    if (firstSecond.ok) {
      expect(firstSecond.menu.allowedIds).toEqual(['trim-head-1s']);
    }

    const introOfSelected = buildExactConstrainedTrimMenu({
      prompt: 'Trim 1 second from the intro of the selected clip.',
      allowedOperationKinds: ['timeline.trimClip'],
      clips: clips3,
      selectedClipIds: ['main'],
    });
    expect(introOfSelected.ok).toBe(true);
    if (introOfSelected.ok) {
      expect(introOfSelected.menu.allowedIds).toEqual(['trim-head-1s']);
      expect(introOfSelected.menu.choices[0]?.operations[0]).toMatchObject({ clipId: 'main' });
    }
  });

  it('keeps domain-modified read-only QC prompts read-only while preserving explicit mixed edit controls', () => {
    const readOnlyPrompts = [
      'Check for audio issues on this clip, do not add a title.',
      'Please check for audio issues on this clip, do not add a title.',
      'Can you check for audio issues on this clip?',
      'Check whether this clip has mistakes, do not add a title.',
      'Check if there are any audio issues in this video, do not add a title.',
      'Are there any audio issues in this video? Do not add a title.',
      'Is there any problem in this video?',
      'Inspect for video sync glitches on this timeline.',
      'Scan this export for audio issues.',
      'Run a quality check on this clip, do not add a title.',
      'Run QC on this video, do not edit anything.',
      'Quality check this timeline, do not add a title.',
      'مشکلات صدای این کلیپ را بررسی کن و تیتر اضافه نکن',
      'بررسی کیفیت این ویدیو',
      'آیا این فیلم مشکلی دارد؟',
      'مشکلات این ویدیو چیست؟',
    ];
    for (const prompt of readOnlyPrompts) {
      const route = routeCreativeSkillRequest({ prompt, hasTimelineClips: true });
      expect(route.allowedOperationKinds, prompt).toEqual([]);
      expect(route.activateEditingSkills, prompt).toBe(false);
    }

    // Unconstrained explicit QC run preserves T-B04b QC repair workflow contract (AgentPanel.qc.test.tsx).
    const fullQcRun = routeCreativeSkillRequest({
      prompt: 'Run a quality check on my film',
      hasTimelineClips: true,
    });
    expect(fullQcRun.allowedOperationKinds.length).toBeGreaterThan(0);

    const fixAudio = routeCreativeSkillRequest({
      prompt: 'Check for audio issues on this clip and fix them.',
      hasTimelineClips: true,
    });
    expect(fixAudio.allowedOperationKinds.length).toBeGreaterThan(0);

    const qcAndFix = routeCreativeSkillRequest({
      prompt: 'Run a quality check on this clip and fix any issues.',
      hasTimelineClips: true,
    });
    expect(qcAndFix.allowedOperationKinds.length).toBeGreaterThan(0);

    const checkAndTitle = routeCreativeSkillRequest({
      prompt: 'Check for audio issues and add a title.',
      hasTimelineClips: true,
    });
    expect(checkAndTitle.allowedOperationKinds).toContain('text.insertTemplate');
  });

  it('routes affirmative EN/FA title resize prompts to motion.setKeyframe without widening unrelated typography or read-only requests', () => {
    for (const resizePrompt of [
      'Make that title smaller.',
      'Make the title bigger.',
      'Make this headline larger.',
      'Shrink that title.',
      'Enlarge the text.',
      'Resize the title.',
      'Reduce the title size.',
      'Increase the text size.',
      'این تیتر را کوچک‌تر کن',
      'عنوان را بزرگ‌تر کن',
      'سایز متن را کم کن',
      'اندازه این تیتر را بزرگ کن',
      'تغییر اندازه تیتر',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: resizePrompt,
        hasTimelineClips: true,
        contextWindowTokens: 8_192,
      });
      expect(decision.taskCategory, resizePrompt).toBe('typography');
      expect(decision.allowedOperationKinds, resizePrompt).toEqual(['motion.setKeyframe']);
      expect(decision.requiresSourceObservation, resizePrompt).toBe(false);
    }

    // English title resize keeps zero Persian/RTL overhead.
    const enResize = routeCreativeSkillRequest({
      prompt: 'Make that title smaller.',
      hasTimelineClips: true,
      contextWindowTokens: 8_192,
    });
    expect(enResize.activeSkillIds).toEqual(['typography-visual-design']);
    expect(enResize.language.estimatedExtraGuideBytes).toBe(0);

    // Unrelated typography, quoted resize literals, negated resizes, and caption-only requests MUST NOT widen.
    for (const nonResizeTypography of [
      'Add a title.',
      'Add a Persian title.',
      'Change the title text to Launch Day.',
      'Add a title that says "Make it smaller".',
      'Change the title text to Hello, do not make it smaller.',
      'متن تیتر را عوض کن ولی کوچک‌تر نکن',
      'Improve the Persian subtitles.',
      'Make the captions smaller.',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: nonResizeTypography,
        hasTimelineClips: true,
      });
      expect(decision.taskCategory, nonResizeTypography).toBe('typography');
      expect(decision.allowedOperationKinds, nonResizeTypography).not.toContain(
        'motion.setKeyframe',
      );
    }

    // Read-only / negated / advisory title-size prompts stay strictly read-only.
    for (const readOnlyTitlePrompt of [
      'Do not make that title smaller.',
      'Should I make that title smaller?',
      'How do I resize that title?',
      'Inspect the title size, do not edit anything.',
      'آیا باید تیتر را کوچک‌تر کنم؟',
      'تیتر را فقط بررسی کن و کوچک‌تر نکن',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: readOnlyTitlePrompt,
        hasTimelineClips: true,
      });
      expect(decision.allowedOperationKinds, readOnlyTitlePrompt).toEqual([]);
      expect(decision.requiresSourceObservation, readOnlyTitlePrompt).toBe(false);
    }
  });

  it('supports explicit EN/FA source observation + trim while keeping ordinary trims, negated observation, inspect-only, and 8K budgets bounded', () => {
    for (const obsTrimPrompt of [
      'Inspect the source video and trim its opening.',
      'Examine the source footage and trim 2 seconds off the start.',
      'Watch the source clip and shorten the intro.',
      'Review this video and trim its opening.',
      'ویدیوی منبع را بررسی کن و ابتدایش را کوتاه کن',
      'ویدئوی منبع را ببین و اولش را کوتاه کن',
      'فوتیج منبع را بازبینی کن و ابتدای آن را تریم کن',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: obsTrimPrompt,
        hasTimelineClips: true,
        contextWindowTokens: 8_192,
      });
      expect(decision.taskCategory, obsTrimPrompt).toBe('direct-edit');
      expect(decision.activateEditingSkills, obsTrimPrompt).toBe(false);
      expect(decision.activeSkillIds, obsTrimPrompt).toEqual([]);
      expect(decision.activeSkillBodyText, obsTrimPrompt).toBeUndefined();
      expect(decision.allowedOperationKinds, obsTrimPrompt).toEqual(['timeline.trimClip']);
      expect(decision.requiresSourceObservation, obsTrimPrompt).toBe(true);
      expect(decision.language.estimatedExtraGuideBytes, obsTrimPrompt).toBe(0);
    }

    // Ordinary direct trims and negated-observation trims stay lightweight (no source observation).
    for (const lightweightTrimPrompt of [
      'Trim this video clip by two seconds.',
      'Trim the source video by 2 seconds.',
      'این کلیپ ویدیویی را دو ثانیه کوتاه کن',
      "Don't inspect the source video, just trim its opening.",
      'Do not inspect the source video; trim its opening.',
      'Trim its opening without inspecting the source video.',
      'Skip inspecting the source video and trim its opening.',
      'Trim the opening, do not inspect the source video.',
      'ویدیوی منبع را بررسی نکن، فقط ابتدایش را کوتاه کن',
      'بدون بررسی ویدیوی منبع ابتدایش را کوتاه کن',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: lightweightTrimPrompt,
        hasTimelineClips: true,
        contextWindowTokens: 8_192,
      });
      expect(decision.taskCategory, lightweightTrimPrompt).toBe('direct-edit');
      expect(decision.allowedOperationKinds, lightweightTrimPrompt).toEqual(['timeline.trimClip']);
      expect(decision.requiresSourceObservation, lightweightTrimPrompt).toBe(false);
    }

    // Inspect-only, double-negated, Persian SOV negated, and advisory prompts stay strictly read-only.
    for (const readOnlyObsPrompt of [
      'Inspect the source video.',
      'Inspect the source video, do not trim it.',
      "Don't inspect the source video.",
      'Do not inspect the source video or trim its opening.',
      'Should I inspect the source video and trim its opening?',
      'Explain how to inspect the source video and trim its opening.',
      'ویدیوی منبع را بررسی کن',
      'ویدیوی منبع را بررسی نکن، کوتاهش نکن',
      'ویدیوی منبع را بررسی نکن و ابتدایش را کوتاه نکن',
      'این کلیپ را کوتاه نکن',
      'سایز متن را کم نکن',
      'سایز تیتر را زیاد نکن',
      'اندازه متن را کم نکن',
      'تیتر را کوچک‌تر نکن',
      'این تیتر را کوچک‌تر نکن',
      'اندازه تیتر را بزرگ نکن',
      'عنوان را بزرگ‌تر نکن',
      'آیا باید ویدیوی منبع را بررسی کنم و ابتدایش را کوتاه کنم؟',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: readOnlyObsPrompt,
        hasTimelineClips: true,
        contextWindowTokens: 8_192,
      });
      expect(decision.allowedOperationKinds, readOnlyObsPrompt).toEqual([]);
      expect(decision.requiresSourceObservation, readOnlyObsPrompt).toBe(false);
    }

    // Compound Persian affirmative text edits with a negated resize clause must NOT widen to motion.setKeyframe.
    for (const compoundNegatedResizePrompt of [
      'متن تیتر را عوض کن ولی سایز متن را کم نکن',
      'متن تیتر را عوض کن ولی اندازه تیتر را زیاد نکن',
      'عنوان را تغییر بده ولی سایزش را کم نکن',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: compoundNegatedResizePrompt,
        hasTimelineClips: true,
        contextWindowTokens: 8_192,
      });
      expect(decision.taskCategory, compoundNegatedResizePrompt).toBe('typography');
      expect(decision.allowedOperationKinds, compoundNegatedResizePrompt).toContain(
        'text.setContent',
      );
      expect(decision.allowedOperationKinds, compoundNegatedResizePrompt).not.toContain(
        'motion.setKeyframe',
      );
    }

    // Compound Persian negative-plus-retime positive control stays editable.
    const compoundRetime = routeCreativeSkillRequest({
      prompt: 'عنوان فارسی را ترجمه نکن. فقط دو ثانیه دیرتر بیاید.',
      hasTimelineClips: true,
      contextWindowTokens: 8_192,
    });
    expect(compoundRetime.taskCategory).toBe('typography');
    expect(compoundRetime.allowedOperationKinds).toContain('timeline.moveClip');

    // 8K context-budget verification for both routes.
    const obsTrim8k = routeCreativeSkillRequest({
      prompt: 'Inspect the source video and trim its opening.',
      hasTimelineClips: true,
      contextWindowTokens: 8_192,
    });
    const obsTrimBudget = computeSmallModelContextBudget({
      contextWindowTokens: 8_192,
      systemInstructionBytes: 1_800,
      toolSchemaBytes: 4_500,
      skillDirectoryBytes: utf8ByteLength(obsTrim8k.compactDirectoryText ?? ''),
      skillBodyBytes: utf8ByteLength(obsTrim8k.activeSkillBodyText ?? ''),
      userPromptBytes: utf8ByteLength('Inspect the source video and trim its opening.'),
      historyBytes: 1_200,
      mediaEvidenceBytes: 1_500,
    });
    expect(obsTrimBudget.budgetTier).toBe('compact');
    expect(obsTrimBudget.fits).toBe(true);

    const resize8k = routeCreativeSkillRequest({
      prompt: 'Make that title smaller.',
      hasTimelineClips: true,
      contextWindowTokens: 8_192,
    });
    const resizeBudget = computeSmallModelContextBudget({
      contextWindowTokens: 8_192,
      systemInstructionBytes: 1_800,
      toolSchemaBytes: 3_600,
      skillDirectoryBytes: utf8ByteLength(resize8k.compactDirectoryText ?? ''),
      skillBodyBytes: utf8ByteLength(resize8k.activeSkillBodyText ?? ''),
      userPromptBytes: utf8ByteLength('Make that title smaller.'),
      historyBytes: 1_200,
      mediaEvidenceBytes: 0,
    });
    expect(resizeBudget.budgetTier).toBe('compact');
    expect(resizeBudget.fits).toBe(true);
  });

  it('normalizes typographic contractions, scopes mixed affirmative/negated clauses, covers Persian edge cases, and fits 4K/8K budgets', () => {
    // 1. Typographic apostrophes/contractions on disposable intent copy -> read-only, never leaks ops/observation
    for (const curlyNegatedReadOnly of [
      'Don\u2019t resize the title.',
      'Don\u2018t resize the title.',
      'Don\u02bct resize the title.',
      'Don\u2019t make the title smaller.',
      "Don't resize the title and don't change the font.",
      'Don\u2019t resize the title and don\u2019t change the font.',
      'Never resize the title.',
      'Cannot resize the title.',
      'Won\u2019t resize the title.',
      'Doesn\u2019t need resizing on the title.',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: curlyNegatedReadOnly,
        hasTimelineClips: true,
        contextWindowTokens: 4_096,
      });
      expect(decision.allowedOperationKinds, curlyNegatedReadOnly).toEqual([]);
      expect(decision.requiresSourceObservation, curlyNegatedReadOnly).toBe(false);
    }

    // 2. Curly apostrophe negated source observation + affirmative trim -> trim only, no source observation
    const curlyNoObsTrim = routeCreativeSkillRequest({
      prompt: 'Don\u2019t inspect the source video. Trim two seconds.',
      hasTimelineClips: true,
      contextWindowTokens: 4_096,
    });
    expect(curlyNoObsTrim.taskCategory).toBe('direct-edit');
    expect(curlyNoObsTrim.allowedOperationKinds).toEqual(['timeline.trimClip']);
    expect(curlyNoObsTrim.requiresSourceObservation).toBe(false);
    expect(curlyNoObsTrim.activeSkillBodyText).toBeUndefined();

    // Positive control stays observation-enabled
    const positiveObsTrim = routeCreativeSkillRequest({
      prompt: 'Inspect the source video and trim its opening.',
      hasTimelineClips: true,
      contextWindowTokens: 4_096,
    });
    expect(positiveObsTrim.taskCategory).toBe('direct-edit');
    expect(positiveObsTrim.allowedOperationKinds).toEqual(['timeline.trimClip']);
    expect(positiveObsTrim.requiresSourceObservation).toBe(true);

    // 3. Quoted literals remain stripped as literals (neither false resize nor false negation)
    const quotedResizeLiteral = routeCreativeSkillRequest({
      prompt: 'Change the title to \u201cMake it smaller\u201d.',
      hasTimelineClips: true,
    });
    expect(quotedResizeLiteral.taskCategory).toBe('typography');
    expect(quotedResizeLiteral.allowedOperationKinds).toContain('text.setContent');
    expect(quotedResizeLiteral.allowedOperationKinds).not.toContain('motion.setKeyframe');

    const quotedNegationLiteral = routeCreativeSkillRequest({
      prompt: 'Add the title \u201cNever resize\u201d.',
      hasTimelineClips: true,
    });
    expect(quotedNegationLiteral.taskCategory).toBe('typography');
    expect(quotedNegationLiteral.allowedOperationKinds).toContain('text.insertTemplate');
    expect(quotedNegationLiteral.allowedOperationKinds).not.toContain('motion.setKeyframe');

    // 4. Clause-scoped mixed instructions preserve affirmative edits while blocking negated ops
    for (const textOnlyNoResize of [
      'Without resizing the title, change the text to HELLO.',
      'Do not make the title smaller, just change its text.',
      'Don\u2019t make the title smaller, just change its text.',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: textOnlyNoResize,
        hasTimelineClips: true,
        contextWindowTokens: 8_192,
      });
      expect(decision.taskCategory, textOnlyNoResize).toBe('typography');
      expect(decision.allowedOperationKinds, textOnlyNoResize).toContain('text.setContent');
      expect(decision.allowedOperationKinds, textOnlyNoResize).not.toContain('motion.setKeyframe');
      expect(decision.requiresSourceObservation, textOnlyNoResize).toBe(false);
    }

    for (const resizeNoFontChange of [
      'Make that title larger, but do not change the font.',
      'Make that title larger, but don\u2019t change the font.',
      'Make that title larger without changing the font.',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: resizeNoFontChange,
        hasTimelineClips: true,
        contextWindowTokens: 8_192,
      });
      expect(decision.taskCategory, resizeNoFontChange).toBe('typography');
      expect(decision.allowedOperationKinds, resizeNoFontChange).toContain('motion.setKeyframe');
      expect(decision.allowedOperationKinds, resizeNoFontChange).not.toContain('text.setTemplate');
      expect(decision.allowedOperationKinds, resizeNoFontChange).not.toContain(
        'caption.setTemplate',
      );
      expect(decision.requiresSourceObservation, resizeNoFontChange).toBe(false);
    }

    const resizeNoTextChange = routeCreativeSkillRequest({
      prompt: 'Make the title smaller without changing the text.',
      hasTimelineClips: true,
      contextWindowTokens: 8_192,
    });
    expect(resizeNoTextChange.taskCategory).toBe('typography');
    expect(resizeNoTextChange.allowedOperationKinds).toContain('motion.setKeyframe');
    expect(resizeNoTextChange.allowedOperationKinds).not.toContain('text.setContent');

    const resizeNoInsert = routeCreativeSkillRequest({
      prompt: 'Without adding a new title, make that title smaller.',
      hasTimelineClips: true,
      contextWindowTokens: 8_192,
    });
    expect(resizeNoInsert.taskCategory).toBe('typography');
    expect(resizeNoInsert.allowedOperationKinds).toContain('motion.setKeyframe');
    expect(resizeNoInsert.allowedOperationKinds).not.toContain('text.insertTemplate');

    // 5. Persian negated resizes and inspection questions containing دیرتر / زودتر stay read-only
    for (const faReadOnly of [
      'عنوان را کوچک نکن',
      'تیتر را ریسایز نکن',
      'تغییر اندازه نده',
      'عنوان را تغییر اندازه نده',
      'نباید عنوان را کوچک کنی',
      'نمی‌خوام عنوان رو کوچیک کنی',
      'آیا این عنوان دیرتر ظاهر می‌شود؟',
      'آیا این عنوان دیرتر ظاهر شود؟',
      'چرا این کلیپ زودتر تمام می‌شود؟',
      'بررسی کن آیا عنوان دیرتر می‌آید؟',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: faReadOnly,
        hasTimelineClips: true,
        contextWindowTokens: 4_096,
      });
      expect(decision.allowedOperationKinds, faReadOnly).toEqual([]);
      expect(decision.requiresSourceObservation, faReadOnly).toBe(false);
    }

    // Subject-prefixed / unnormalized English negations stay read-only
    for (const subjectNeg of [
      'I wouldn\u2019t resize the title.',
      'I didn\u2019t ask to resize the title.',
      'Cant resize the title.',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: subjectNeg,
        hasTimelineClips: true,
        contextWindowTokens: 4_096,
      });
      expect(decision.allowedOperationKinds, subjectNeg).toEqual([]);
    }

    // Single-quoted literals with internal contractions never leak resize ops
    for (const singleQuotedContraction of [
      "Change the title to 'Don't resize'.",
      'Change the title to \u2018Don\u2019t resize\u2019.',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: singleQuotedContraction,
        hasTimelineClips: true,
      });
      expect(decision.taskCategory, singleQuotedContraction).toBe('typography');
      expect(decision.allowedOperationKinds, singleQuotedContraction).toContain('text.setContent');
      expect(decision.allowedOperationKinds, singleQuotedContraction).not.toContain(
        'motion.setKeyframe',
      );
    }

    // Mixed move/retime + negated resize/trim/translate, target-scoped video prohibition, em-dash/colon boundaries, Persian enclitic trim, and mixed EN/FA without font
    const moveNoResize = routeCreativeSkillRequest({
      prompt: 'Without resizing the title, move the title two seconds later.',
      hasTimelineClips: true,
    });
    expect(moveNoResize.allowedOperationKinds).toContain('timeline.moveClip');
    expect(moveNoResize.allowedOperationKinds).not.toContain('motion.setKeyframe');

    const moveNoTrim = routeCreativeSkillRequest({
      prompt: 'Do not trim the clip, only move it two seconds later.',
      hasTimelineClips: true,
    });
    expect(moveNoTrim.allowedOperationKinds).toEqual(['timeline.moveClip']);

    const moveNoTranslate = routeCreativeSkillRequest({
      prompt: 'Don\u2019t translate عنوان فارسی, just move it 2 seconds later.',
      hasTimelineClips: true,
    });
    expect(moveNoTranslate.allowedOperationKinds).toContain('timeline.moveClip');
    expect(moveNoTranslate.allowedOperationKinds).not.toContain('text.setContent');

    const dontTouchVideoEditTitle = routeCreativeSkillRequest({
      prompt: 'Don\u2019t touch the video, just change the title text to HELLO.',
      hasTimelineClips: true,
    });
    expect(dontTouchVideoEditTitle.taskCategory).toBe('typography');
    expect(dontTouchVideoEditTitle.allowedOperationKinds).toContain('text.setContent');
    expect(dontTouchVideoEditTitle.allowedOperationKinds).not.toContain('timeline.trimClip');

    const dontModifyFootageAddTitle = routeCreativeSkillRequest({
      prompt: 'Don\u2019t modify the footage, just add a title.',
      hasTimelineClips: true,
    });
    expect(dontModifyFootageAddTitle.taskCategory).toBe('typography');
    expect(dontModifyFootageAddTitle.allowedOperationKinds).toContain('text.insertTemplate');

    for (const dashOrColonTrim of [
      'Don\u2019t inspect the source video \u2014 trim two seconds.',
      'Don\u2019t inspect the source video: trim two seconds.',
      'کلیپ را حذف نکن، فقط دو ثانیه کوتاهش کن',
      'بدون بررسی ویدیوی منبع دو ثانیه کوتاهش کن',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: dashOrColonTrim,
        hasTimelineClips: true,
      });
      expect(decision.allowedOperationKinds, dashOrColonTrim).toEqual(['timeline.trimClip']);
      expect(decision.requiresSourceObservation, dashOrColonTrim).toBe(false);
    }

    const mixedEnFaNoFont = routeCreativeSkillRequest({
      prompt: 'بدون تغییر font، عنوان را بزرگ‌تر کن',
      hasTimelineClips: true,
    });
    expect(mixedEnFaNoFont.allowedOperationKinds).toContain('motion.setKeyframe');
    expect(mixedEnFaNoFont.allowedOperationKinds).not.toContain('text.setTemplate');
    expect(mixedEnFaNoFont.allowedOperationKinds).not.toContain('caption.setTemplate');

    // Action vs object separation: resizing "the text" / "متن" / "subtitle text" with explicit
    // no-content-change restriction MUST exclude text.setContent / caption.setSegmentText
    // while keeping lawful scale/template edits, including conjoined exclusions.
    for (const resizeNoRewrite of [
      'Make the text bigger without changing the words.',
      'Make the title smaller without changing the text.',
      'Resize the title, but don\u2019t rewrite the text.',
      'Make the text larger, do not edit the wording.',
      'متن را بزرگ‌تر کن بدون تغییر متن',
      'سایز متن را بزرگ کن ولی متنش را عوض نکن',
      'متن عنوان را کوچک‌تر کن بدون تغییر کلمات',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: resizeNoRewrite,
        hasTimelineClips: true,
        contextWindowTokens: 8_192,
      });
      expect(decision.taskCategory, resizeNoRewrite).toBe('typography');
      expect(decision.allowedOperationKinds, resizeNoRewrite).toContain('motion.setKeyframe');
      expect(decision.allowedOperationKinds, resizeNoRewrite).not.toContain('text.setContent');
      expect(decision.allowedOperationKinds, resizeNoRewrite).not.toContain(
        'caption.setSegmentText',
      );
    }

    // Conjoined exclusions: both font/template AND text content excluded while keeping resize
    for (const conjoinedExcl of [
      'Don\u2019t change the font or text, just make the title smaller.',
      'Without changing the font or words, make the text bigger.',
      'بدون تغییر فونت یا متن، عنوان را بزرگ‌تر کن',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: conjoinedExcl,
        hasTimelineClips: true,
        contextWindowTokens: 8_192,
      });
      expect(decision.taskCategory, conjoinedExcl).toBe('typography');
      expect(decision.allowedOperationKinds, conjoinedExcl).toContain('motion.setKeyframe');
      expect(decision.allowedOperationKinds, conjoinedExcl).not.toContain('text.setContent');
      expect(decision.allowedOperationKinds, conjoinedExcl).not.toContain('text.setTemplate');
      expect(decision.allowedOperationKinds, conjoinedExcl).not.toContain('caption.setTemplate');
    }

    // Caption-only resize without changing wording excludes caption.setSegmentText while keeping caption.setTemplate
    for (const captionNoRewrite of [
      'Make the subtitle text bigger without changing the words.',
      'Make the caption bigger without changing the text.',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: captionNoRewrite,
        hasTimelineClips: true,
        contextWindowTokens: 8_192,
      });
      expect(decision.taskCategory, captionNoRewrite).toBe('typography');
      expect(decision.allowedOperationKinds, captionNoRewrite).toContain('caption.setTemplate');
      expect(decision.allowedOperationKinds, captionNoRewrite).not.toContain(
        'caption.setSegmentText',
      );
      expect(decision.allowedOperationKinds, captionNoRewrite).not.toContain('text.setContent');
    }

    // Explicit rename/change requests & quoted text remain editable with text.setContent
    for (const explicitRewrite of [
      'Without resizing the title, change the text to HELLO.',
      'Don\u2019t change the font, rename the title to LAUNCH.',
      'Change the title to "Never change the words".',
      'متن تیتر را به سلام عوض کن ولی سایزش را کم نکن',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: explicitRewrite,
        hasTimelineClips: true,
        contextWindowTokens: 8_192,
      });
      expect(decision.taskCategory, explicitRewrite).toBe('typography');
      expect(decision.allowedOperationKinds, explicitRewrite).toContain('text.setContent');
    }

    // Residual factual EN questions with edit verbs stay read-only; polite Persian requests remain editable
    for (const factualEnQuestion of [
      'Why did the clip move?',
      'Does the title move after 2 seconds?',
      'When does the caption fade?',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: factualEnQuestion,
        hasTimelineClips: true,
      });
      expect(decision.allowedOperationKinds, factualEnQuestion).toEqual([]);
    }

    const politeFaResize = routeCreativeSkillRequest({
      prompt: 'آیا عنوان را می‌توانی کوچک‌تر کنی؟',
      hasTimelineClips: true,
    });
    expect(politeFaResize.allowedOperationKinds).toContain('motion.setKeyframe');

    const politeFaTrim = routeCreativeSkillRequest({
      prompt: 'آیا می‌شود این کلیپ را دو ثانیه کوتاه کنی؟',
      hasTimelineClips: true,
    });
    expect(politeFaTrim.allowedOperationKinds).toEqual(['timeline.trimClip']);

    // Canonical Persian polite-request word order ("آیا می‌توانی ...") stays editable while 3rd-person diagnostic stays read-only
    expect(
      routeCreativeSkillRequest({
        prompt: 'آیا می‌توانی عنوان را کوچک‌تر کنی؟',
        hasTimelineClips: true,
      }).allowedOperationKinds,
    ).toContain('motion.setKeyframe');
    expect(
      routeCreativeSkillRequest({
        prompt: 'آیا می‌توانید این کلیپ را دو ثانیه کوتاه کنید؟',
        hasTimelineClips: true,
      }).allowedOperationKinds,
    ).toEqual(['timeline.trimClip']);
    const politeFaNoRewrite = routeCreativeSkillRequest({
      prompt: 'آیا می‌تونی متن رو بزرگ‌تر کنی بدون تغییر کلمات؟',
      hasTimelineClips: true,
    });
    expect(politeFaNoRewrite.allowedOperationKinds).toContain('motion.setKeyframe');
    expect(politeFaNoRewrite.allowedOperationKinds).not.toContain('text.setContent');
    expect(
      routeCreativeSkillRequest({
        prompt: 'آیا می‌شود عنوان دیرتر ظاهر شود؟',
        hasTimelineClips: true,
      }).allowedOperationKinds,
    ).toEqual([]);

    // Motion + caption no-content-change / no-font-change exclusions enforced before returning ops
    for (const motionCaptionNoRewrite of [
      'Animate the subtitle fade-in without changing the text.',
      'Zoom the captions without changing the font or words.',
      'انیمیشن فید برای زیرنویس بگذار بدون تغییر متن',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: motionCaptionNoRewrite,
        hasTimelineClips: true,
      });
      expect(decision.taskCategory, motionCaptionNoRewrite).toBe('motion');
      expect(decision.allowedOperationKinds, motionCaptionNoRewrite).not.toContain(
        'caption.setSegmentText',
      );
      expect(decision.allowedOperationKinds, motionCaptionNoRewrite).not.toContain(
        'text.setContent',
      );
    }
    expect(
      routeCreativeSkillRequest({
        prompt: 'Zoom the captions without changing the font or words.',
        hasTimelineClips: true,
      }).allowedOperationKinds,
    ).not.toContain('caption.setTemplate');

    // EN/FA property adjustments (scale/opacity/position/readability/ezafe property) never override no-content-change
    for (const propertyNoRewrite of [
      'سایز متن را تغییر بده بدون تغییر متن',
      'اندازه متن را تغییر بده بدون تغییر متن',
      'سایز عنوان را تغییر بده بدون تغییر کلمات',
      'فونت عنوان را عوض کن ولی متنش را عوض نکن',
      'رنگ متن را عوض کن ولی متن را عوض نکن',
      'Change the text scale without changing the words.',
      'Set the text scale to 1.5 without changing the text.',
      'Change the text opacity without changing the words.',
      'Change the text position without changing the words.',
      'Make the text bigger so it is easier to read without changing the words.',
      'Make the text titled Intro bigger without changing the words.',
      'Make the text bigger without changing what it says.',
      'Make the text bigger without changing a single word.',
      'Update the text size without changing the words.',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: propertyNoRewrite,
        hasTimelineClips: true,
      });
      expect(decision.allowedOperationKinds.length, propertyNoRewrite).toBeGreaterThan(0);
      expect(decision.allowedOperationKinds, propertyNoRewrite).not.toContain('text.setContent');
      expect(decision.allowedOperationKinds, propertyNoRewrite).not.toContain(
        'caption.setSegmentText',
      );
    }
    expect(
      routeCreativeSkillRequest({
        prompt: 'Update the text size without changing the words.',
        hasTimelineClips: true,
      }).allowedOperationKinds,
    ).toContain('motion.setKeyframe');

    // Scale / switch / increase actions paired with negations stay editable and scoped
    for (const scaleOrSwitchNoRewrite of [
      'Scale the title text up without changing the words.',
      'Scale the caption up without changing the words.',
      'Increase the text scale without changing the words.',
      'Don\u2019t change the words, switch the font.',
      'Don\u2019t rewrite the text, switch to a bold font.',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: scaleOrSwitchNoRewrite,
        hasTimelineClips: true,
      });
      expect(decision.allowedOperationKinds.length, scaleOrSwitchNoRewrite).toBeGreaterThan(0);
      expect(decision.allowedOperationKinds, scaleOrSwitchNoRewrite).not.toContain(
        'text.setContent',
      );
      expect(decision.allowedOperationKinds, scaleOrSwitchNoRewrite).not.toContain(
        'caption.setSegmentText',
      );
    }
    const scaleNoFont = routeCreativeSkillRequest({
      prompt: 'Scale the title down, don\u2019t change the font.',
      hasTimelineClips: true,
    });
    expect(scaleNoFont.allowedOperationKinds).toContain('motion.setKeyframe');
    expect(scaleNoFont.allowedOperationKinds).not.toContain('text.setTemplate');

    // Positive Persian retime & resize controls remain editable
    for (const faRetimeEdit of [
      'عنوان فارسی را ترجمه نکن. فقط دو ثانیه دیرتر بیاید.',
      'این متن رو ترجمه نکن، فقط ۲ ثانیه دیرتر شروع شه',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: faRetimeEdit,
        hasTimelineClips: true,
        contextWindowTokens: 8_192,
      });
      expect(decision.taskCategory, faRetimeEdit).toBe('typography');
      expect(decision.allowedOperationKinds, faRetimeEdit).toContain('timeline.moveClip');
      expect(decision.allowedOperationKinds, faRetimeEdit).toContain('motion.setKeyframe');
      expect(decision.allowedOperationKinds, faRetimeEdit).not.toContain('text.setContent');
    }

    // 6. Verify 4K and 8K context budgets fit cleanly on the scoped routes
    for (const windowTokens of [4_096, 8_192] as const) {
      for (const prompt of [
        'Don\u2019t resize the title.',
        'Don\u2019t inspect the source video. Trim two seconds.',
        'Without resizing the title, change the text to HELLO.',
        'Do not make the title smaller, just change its text.',
        'Make that title larger, but do not change the font.',
      ]) {
        const route = routeCreativeSkillRequest({
          prompt,
          hasTimelineClips: true,
          contextWindowTokens: windowTokens,
        });
        const schemaBytes =
          route.allowedOperationKinds.length === 0
            ? 800
            : utf8ByteLength(
                JSON.stringify(
                  createModelVisibleJoyCodeProposalParameters(
                    filterModelVisibleOperationDefinitions(route.allowedOperationKinds),
                  ),
                ),
              );
        const budget = computeSmallModelContextBudget({
          contextWindowTokens: windowTokens,
          systemInstructionBytes: 1_200,
          toolSchemaBytes: schemaBytes,
          skillDirectoryBytes: utf8ByteLength(route.compactDirectoryText ?? ''),
          skillBodyBytes: utf8ByteLength(route.activeSkillBodyText ?? ''),
          userPromptBytes: utf8ByteLength(prompt),
          historyBytes: 400,
          mediaEvidenceBytes: 0,
        });
        expect(budget.budgetTier, `${windowTokens}:${prompt}`).toBe('compact');
        expect(budget.fits, `${windowTokens}:${prompt}`).toBe(true);
      }
    }
  });

  it('scopes title/caption size edits and motion scale strictly by requested action across plain, constrained EN/FA, caption-only, and positive combined requests (4K/8K)', () => {
    // 1. Plain EN/FA title resize -> motion.setKeyframe ONLY (no text.setContent / text.insertTemplate / text.setTemplate)
    for (const plainResize of [
      'Make that title smaller.',
      'Make the text bigger.',
      'این تیتر را کوچک‌تر کن',
      'عنوان را بزرگ‌تر کن',
    ]) {
      for (const contextWindowTokens of [4_096, 8_192] as const) {
        const decision = routeCreativeSkillRequest({
          prompt: plainResize,
          hasTimelineClips: true,
          contextWindowTokens,
        });
        expect(decision.taskCategory, `${contextWindowTokens}:${plainResize}`).toBe('typography');
        expect(decision.allowedOperationKinds, `${contextWindowTokens}:${plainResize}`).toEqual([
          'motion.setKeyframe',
        ]);
      }
    }

    // 2. Constrained EN/FA resize (including rows 59, 72, 73 & Persian keep-untouched phrasing) -> motion.setKeyframe ONLY
    for (const constrainedResize of [
      'Make the text bigger, but keep the wording unchanged.',
      'Increase the font size and leave the text untouched.',
      'Make the text bigger without changing the words.',
      'Change the font size and leave the text untouched.',
      'اندازه متن را بزرگ‌تر کن ولی نوشته را دست نخورده بگذار',
      'اندازه متن را بزرگ‌تر کن و متن را بدون تغییر نگه دار',
    ]) {
      for (const contextWindowTokens of [4_096, 8_192] as const) {
        const decision = routeCreativeSkillRequest({
          prompt: constrainedResize,
          hasTimelineClips: true,
          contextWindowTokens,
        });
        expect(decision.taskCategory, `${contextWindowTokens}:${constrainedResize}`).toBe(
          'typography',
        );
        expect(
          decision.allowedOperationKinds,
          `${contextWindowTokens}:${constrainedResize}`,
        ).toEqual(['motion.setKeyframe']);
      }
    }

    // 3. Motion-branch scale on existing titles -> motion.setKeyframe ONLY (never leaks text.setContent/insertTemplate/setTemplate)
    for (const motionScale of [
      'Scale the title up, keep the wording unchanged.',
      'Scale the title text up.',
      'Increase the text scale.',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: motionScale,
        hasTimelineClips: true,
        contextWindowTokens: 8_192,
      });
      expect(decision.taskCategory, motionScale).toBe('motion');
      expect(decision.allowedOperationKinds, motionScale).toEqual(['motion.setKeyframe']);
    }

    // 4. Caption-only size edits -> caption.setTemplate ONLY (no caption.setSegmentText, no text.setContent)
    for (const captionSize of [
      'Make the subtitle text bigger.',
      'Make the caption bigger, keep the wording unchanged.',
      'Make the captions smaller.',
    ]) {
      for (const contextWindowTokens of [4_096, 8_192] as const) {
        const decision = routeCreativeSkillRequest({
          prompt: captionSize,
          hasTimelineClips: true,
          contextWindowTokens,
        });
        expect(decision.taskCategory, `${contextWindowTokens}:${captionSize}`).toBe('typography');
        expect(decision.allowedOperationKinds, `${contextWindowTokens}:${captionSize}`).toEqual([
          'caption.setTemplate',
        ]);
      }
    }

    // 5. Positive combined requests include BOTH motion.setKeyframe AND the requested positive action
    const resizeAndRewriteEn = routeCreativeSkillRequest({
      prompt: 'Make that title bigger and change the text to LAUNCH.',
      hasTimelineClips: true,
      contextWindowTokens: 8_192,
    });
    expect(resizeAndRewriteEn.taskCategory).toBe('typography');
    expect(resizeAndRewriteEn.allowedOperationKinds).toEqual([
      'motion.setKeyframe',
      'text.setContent',
    ]);

    const addBiggerTitle = routeCreativeSkillRequest({
      prompt: 'Add a bigger title saying HELLO.',
      hasTimelineClips: true,
      contextWindowTokens: 8_192,
    });
    expect(addBiggerTitle.taskCategory).toBe('typography');
    expect(addBiggerTitle.allowedOperationKinds).toEqual([
      'motion.setKeyframe',
      'text.insertTemplate',
    ]);

    const addBiggerTitleThatSays = routeCreativeSkillRequest({
      prompt: 'Add a bigger title that says HELLO.',
      hasTimelineClips: true,
      contextWindowTokens: 8_192,
    });
    expect(addBiggerTitleThatSays.allowedOperationKinds).toEqual([
      'motion.setKeyframe',
      'text.insertTemplate',
    ]);

    const resizeAndFont = routeCreativeSkillRequest({
      prompt: 'Make the title smaller and switch the font to bold.',
      hasTimelineClips: true,
      contextWindowTokens: 8_192,
    });
    expect(resizeAndFont.taskCategory).toBe('typography');
    expect(resizeAndFont.allowedOperationKinds).toEqual(['motion.setKeyframe', 'text.setTemplate']);

    const resizeAndRewriteFa = routeCreativeSkillRequest({
      prompt: 'این تیتر را بزرگ‌تر کن و متنش را به سلام عوض کن',
      hasTimelineClips: true,
      contextWindowTokens: 8_192,
    });
    expect(resizeAndRewriteFa.taskCategory).toBe('typography');
    expect(resizeAndRewriteFa.allowedOperationKinds).toEqual([
      'motion.setKeyframe',
      'text.setContent',
    ]);

    // Motion + insert title positive control (used by E2E lifecycle fixture)
    const createAndAnimate = routeCreativeSkillRequest({
      prompt: 'Create a title and animate its opacity.',
      hasTimelineClips: true,
      contextWindowTokens: 8_192,
    });
    expect(createAndAnimate.taskCategory).toBe('motion');
    expect(createAndAnimate.allowedOperationKinds).toContain('text.insertTemplate');
    expect(createAndAnimate.allowedOperationKinds).toContain('motion.setKeyframe');
    expect(createAndAnimate.allowedOperationKinds).not.toContain('text.setContent');

    // 5b. Determiner/possessive EN size prompts, Persian ZWNJ ezafe & demonstrative property edits,
    //     "change ... to be bigger", and Persian کم کن / زیاد کن with negation stay strictly action-scoped
    for (const strictSizeOnly of [
      'Increase its font size and leave the text untouched.',
      "Increase the title's font size and keep the wording unchanged.",
      'Set its font size to 72 and preserve the copy.',
      'Increase that font size and leave the text untouched.',
      'Decrease this title size and preserve the copy.',
      'Reduce its font size and leave the wording unchanged.',
      'Change the text to be bigger without changing the words.',
      'Change the title to be larger, leave the text untouched.',
      'Update the title to be smaller, keep the wording unchanged.',
      'اندازه‌ی متن را تغییر بده',
      'اندازه‌ی متن را تغییر بده ولی کلمات را دست نخورده بگذار',
      'اندازه‌ی فونت را زیاد کن',
      'اندازه فونت متن را زیاد کن',
      'اندازه این متن را تغییر بده',
      'اندازه این متن را تغییر بده ولی نوشته را عوض نکن',
      'سایز این تیتر را تغییر بده',
      'سایز این متن را تغییر بده',
      'اندازه این فونت را تغییر بده',
      'اندازه‌ی این متن را تغییر بده و نوشته را عوض نکن',
      'اندازه این تیتر را کم کن بدون تغییر کلمات',
      'اندازه فونت تیتر را زیاد کن و متنش را عوض نکن',
      'اندازه فونت این تیتر را تغییر بده',
      'اندازه فونت این تیتر را تغییر بده ولی نوشته را عوض نکن',
      'این تیتر را کوچک‌تر کن و به سایز ۲۴ تغییر بده ولی نوشته را عوض نکن',
      'این تیتر را بزرگ‌تر کن و به رنگ قرمز تغییر بده ولی متنش را عوض نکن',
      'این تیتر را بزرگ‌تر کن و به ۲ برابر تغییر بده',
      'Make the title bigger and set it to 150% without changing the words.',
      'Make the title bigger and set it to 1.5x, leave the text untouched.',
      'Make the title bigger and set it to 200 percent.',
      'Make the title bigger and change it to 2x scale.',
      "Change the text's size without changing the words.",
      "Update this text's size and keep the words intact.",
      "Set the text's size to 64 and leave the wording unchanged.",
      'Make the title bigger, leave the captions untouched.',
    ]) {
      for (const windowTokens of [4_096, 8_192] as const) {
        const decision = routeCreativeSkillRequest({
          prompt: strictSizeOnly,
          hasTimelineClips: true,
          contextWindowTokens: windowTokens,
        });
        expect(['typography', 'motion'], `${windowTokens}:${strictSizeOnly}`).toContain(
          decision.taskCategory,
        );
        expect(decision.allowedOperationKinds, `${windowTokens}:${strictSizeOnly}`).toEqual([
          'motion.setKeyframe',
        ]);
      }
    }

    for (const captionSizeOnly of [
      "Increase the caption's font size, preserve the copy.",
      'Increase its subtitle size and keep the words as-is.',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: captionSizeOnly,
        hasTimelineClips: true,
        contextWindowTokens: 8_192,
      });
      expect(decision.allowedOperationKinds, captionSizeOnly).toEqual(['caption.setTemplate']);
    }

    // 5c. Combined anaphoric rewrites, explicit replace-with-quoted-literal (Row 76 + punctuated/compound variants), named templates / restyle, and combined title+caption resize
    for (const combinedRewrite of [
      'Make the title bigger and change it to "LAUNCH".',
      'Make the title bigger and replace it with "LAUNCH".',
      "Replace the title with 'Summer' and make it bigger.",
      'Replace the title with "Summer" and make it bigger.',
      "Replace the title with 'Summer', and make it bigger.",
      "Replace the title with 'Summer'. Make it bigger.",
      "Replace the title with 'Summer'; make it bigger.",
      "Replace the title with 'Summer', then make it bigger.",
      "Replace the title with 'Summer' — make it bigger.",
      "Replace the title with 'Summer' without changing the font, and make it bigger.",
      "Replace the title with 'Summer' and make font bigger.",
      "Replace the title with 'Summer' and color it red and make it bigger.",
      'این تیتر را بزرگ‌تر کن و به «سلام» تغییر بده',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: combinedRewrite,
        hasTimelineClips: true,
      });
      expect(decision.allowedOperationKinds, combinedRewrite).toEqual([
        'motion.setKeyframe',
        'text.setContent',
      ]);
    }
    expect(
      routeCreativeSkillRequest({
        prompt: "Replace the title with 'Summer' and change the font and make it bigger.",
        hasTimelineClips: true,
      }).allowedOperationKinds,
    ).toEqual(['motion.setKeyframe', 'text.setContent', 'text.setTemplate']);
    expect(
      routeCreativeSkillRequest({
        prompt: "Replace the title with 'Summer' and trim the clip and make it bigger.",
        hasTimelineClips: true,
      }).allowedOperationKinds,
    ).toEqual(['motion.setKeyframe', 'text.setContent', 'timeline.trimClip']);
    expect(
      routeCreativeSkillRequest({
        prompt: 'Make the caption bigger and update it to "HELLO".',
        hasTimelineClips: true,
      }).allowedOperationKinds,
    ).toEqual(['caption.setTemplate', 'caption.setSegmentText']);
    for (const combinedTemplate of [
      'Make the title bigger and use the clean-title template.',
      'Make the text bigger and restyle the title.',
      'Make the title bigger and replace it with a bold font without changing the words.',
      'Make the title bigger and replace it with a new template.',
      'Replace the title with a bold font and make it bigger.',
      'Replace the title with a clean-title template and make it bigger.',
      'Replace the title with a clean_title template and make it bigger.',
      'Replace the title with a modern style and make it bigger.',
      'Replace the title with bold fonts and make it bigger.',
      'Replace the title with a clean preset and make it bigger.',
      'Replace the title with a clean bold condensed sans font and make it bigger.',
      'این تیتر را بزرگ‌تر کن و به فونت بولد تغییر بده بدون تغییر متن',
    ]) {
      const decision = routeCreativeSkillRequest({
        prompt: combinedTemplate,
        hasTimelineClips: true,
      });
      expect(decision.allowedOperationKinds, combinedTemplate).toEqual([
        'motion.setKeyframe',
        'text.setTemplate',
      ]);
    }
    expect(
      routeCreativeSkillRequest({
        prompt: 'Make the title and captions bigger.',
        hasTimelineClips: true,
      }).allowedOperationKinds,
    ).toEqual(['motion.setKeyframe', 'caption.setTemplate']);

    // 6. Verify 4K & 8K context budgets fit cleanly on plain, constrained, and combined resize prompts
    for (const windowTokens of [4_096, 8_192] as const) {
      for (const prompt of [
        'Make that title smaller.',
        'Make the text bigger, but keep the wording unchanged.',
        'Increase the font size and leave the text untouched.',
        'Make that title bigger and change the text to LAUNCH.',
      ]) {
        const route = routeCreativeSkillRequest({
          prompt,
          hasTimelineClips: true,
          contextWindowTokens: windowTokens,
        });
        const schemaBytes = utf8ByteLength(
          JSON.stringify(
            createModelVisibleJoyCodeProposalParameters(
              filterModelVisibleOperationDefinitions(route.allowedOperationKinds),
            ),
          ),
        );
        const budget = computeSmallModelContextBudget({
          contextWindowTokens: windowTokens,
          systemInstructionBytes: 1_200,
          toolSchemaBytes: schemaBytes,
          skillDirectoryBytes: utf8ByteLength(route.compactDirectoryText ?? ''),
          skillBodyBytes: utf8ByteLength(route.activeSkillBodyText ?? ''),
          userPromptBytes: utf8ByteLength(prompt),
          historyBytes: 400,
          mediaEvidenceBytes: 0,
        });
        expect(budget.budgetTier, `${windowTokens}:${prompt}`).toBe('compact');
        expect(budget.fits, `${windowTokens}:${prompt}`).toBe(true);
      }
    }
  });
});
