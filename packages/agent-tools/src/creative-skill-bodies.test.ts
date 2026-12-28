import { describe, expect, it } from 'vitest';
import {
  CREATIVE_SKILL_BODIES,
  CREATIVE_SKILL_BODIES_REVIEW_DATE,
  CREATIVE_SKILL_BODIES_VERSION,
  CREATIVE_SKILL_BODY_IDS,
  CREATIVE_SKILL_COMPACT_CARD_MAX_BYTES,
  LEGACY_JOY_CODE_GUIDE_ALIASES,
  LEGACY_JOY_CODE_GUIDE_IDS,
  findForbiddenCreativeSkillContent,
  getCreativeSkillBody,
  getUtf8ByteLength,
  renderSkillBodyForBudget,
  resolveCreativeSkillBodyId,
  validateCreativeSkillBodies,
  type CreativeSkillBody,
} from './creative-skill-bodies.js';
import {
  CREATIVE_SKILL_EXAMPLES,
  CREATIVE_SKILL_EXAMPLES_REVIEW_DATE,
  CREATIVE_SKILL_EXAMPLES_VERSION,
  CREATIVE_SKILL_EXAMPLE_IDS,
  EDITOR_PAUSE_TRIM_15S_EXAMPLE,
  FOLDING_LAMP_3D_6S_EXAMPLE,
  MULTILINGUAL_TYPOGRAPHY_SUITE_EXAMPLE,
  PRINT_REVEAL_15S_EXAMPLE,
  getCreativeSkillExample,
  validateCreativeSkillExamples,
} from './creative-skill-examples.js';
import { JOY_CODE_OPERATION_KINDS } from './joy-code-plan.js';

describe('creative skill bodies', () => {
  it('passes full validation with zero errors across all 10 bodies and 7 legacy aliases', () => {
    expect(validateCreativeSkillBodies()).toEqual({ valid: true, errors: [] });
    expect(CREATIVE_SKILL_BODIES).toHaveLength(10);
    expect(CREATIVE_SKILL_BODY_IDS).toEqual([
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
    ]);
    expect(LEGACY_JOY_CODE_GUIDE_IDS).toHaveLength(7);
  });

  it('resolves all 10 canonical IDs, versioned lookups, and all 7 legacy joy-code-* aliases cleanly', () => {
    for (const id of CREATIVE_SKILL_BODY_IDS) {
      const body = getCreativeSkillBody(id);
      expect(body).toBeDefined();
      expect(body?.id).toBe(id);
      expect(body?.version).toBe(CREATIVE_SKILL_BODIES_VERSION);
      expect(body?.reviewDate).toBe(CREATIVE_SKILL_BODIES_REVIEW_DATE);
      expect(getCreativeSkillBody(`${id}@1`)?.id).toBe(id);
      expect(getCreativeSkillBody(`${id}@v1`)?.id).toBe(id);
      expect(getCreativeSkillBody(`${id}@99`)).toBeUndefined();
    }

    for (const legacyId of LEGACY_JOY_CODE_GUIDE_IDS) {
      const expectedCanonical = LEGACY_JOY_CODE_GUIDE_ALIASES[legacyId];
      expect(resolveCreativeSkillBodyId(legacyId)).toBe(expectedCanonical);
      expect(getCreativeSkillBody(legacyId)?.id).toBe(expectedCanonical);
    }

    expect(getCreativeSkillBody('nonexistent-skill-id')).toBeUndefined();
    expect(getCreativeSkillBody('')).toBeUndefined();
  });

  it('keeps every compactCard and compact render within 380 UTF-8 bytes for small 4K/8K models', () => {
    for (const body of CREATIVE_SKILL_BODIES) {
      const cardBytes = getUtf8ByteLength(body.compactCard);
      expect(cardBytes).toBeGreaterThan(80);
      expect(cardBytes).toBeLessThanOrEqual(CREATIVE_SKILL_COMPACT_CARD_MAX_BYTES);

      const compactRendered = renderSkillBodyForBudget(body.id, 'compact');
      expect(compactRendered).toBeDefined();
      expect(compactRendered).toBe(`[${body.id}@v${body.version}] ${body.compactCard}`);
      expect(getUtf8ByteLength(compactRendered!)).toBeLessThanOrEqual(
        CREATIVE_SKILL_COMPACT_CARD_MAX_BYTES,
      );
    }
  });

  it('renders distinct compact vs standard tiers via renderSkillBodyForBudget', () => {
    for (const id of CREATIVE_SKILL_BODY_IDS) {
      const compact = renderSkillBodyForBudget(id, 'compact');
      const standard = renderSkillBodyForBudget(id, 'standard');
      expect(compact).toBeDefined();
      expect(standard).toBeDefined();
      expect(standard!.length).toBeGreaterThan(compact!.length);
      expect(standard).toContain(`[${id}@v1]`);
      expect(standard).toContain('Techniques:');
      expect(standard).toContain('Decision criteria:');
      expect(standard).toContain('Common mistakes:');
      expect(standard).toContain('Recovery:');
      expect(standard).toContain('Evaluation:');
    }

    expect(renderSkillBodyForBudget('joy-code-caption-styling', 'compact')).toBe(
      renderSkillBodyForBudget('typography-visual-design', 'compact'),
    );
    expect(renderSkillBodyForBudget('missing-skill', 'standard')).toBeUndefined();
  });

  it('uses only valid JOY_CODE_OPERATION_KINDS across supportedOperations', () => {
    const validOps = new Set<string>(JOY_CODE_OPERATION_KINDS);
    const coveredOps = new Set<string>();

    for (const body of CREATIVE_SKILL_BODIES) {
      for (const op of body.supportedOperations) {
        expect(validOps.has(op)).toBe(true);
        coveredOps.add(op);
      }
    }

    // All 19 model-visible editor operations are covered across the 10 creative bodies.
    expect(coveredOps.size).toBe(JOY_CODE_OPERATION_KINDS.length);
  });

  it('contains zero forbidden URLs, local paths, secrets, generic fluff, or forced bilingual defaults', () => {
    const serializedBodies = JSON.stringify(CREATIVE_SKILL_BODIES);
    expect(findForbiddenCreativeSkillContent(serializedBodies)).toEqual([]);

    // Confirm validator catches each forbidden category on synthetic invalid input.
    const baseBody = CREATIVE_SKILL_BODIES[0]!;
    const invalidBodies: CreativeSkillBody[] = [
      {
        ...baseBody,
        compactCard: 'x'.repeat(CREATIVE_SKILL_COMPACT_CARD_MAX_BYTES + 1),
        purpose:
          'See https://example.com and D:\\Users\\example\\file.txt with sk-1234567890abcdef.',
        techniques: ['Always include both English and Persian captions.', 'Make it cinematic.'],
        supportedOperations: ['timeline.nonExistentOp' as never],
      },
      ...CREATIVE_SKILL_BODIES.slice(1),
    ];

    const result = validateCreativeSkillBodies(invalidBodies);
    expect(result.valid).toBe(false);
    const codes = new Set(result.errors.map((error) => error.code));
    expect(codes.has('COMPACT_CARD_TOO_LARGE')).toBe(true);
    expect(codes.has('FORBIDDEN_URL')).toBe(true);
    expect(codes.has('FORBIDDEN_LOCAL_PATH')).toBe(true);
    expect(codes.has('FORBIDDEN_SECRET')).toBe(true);
    expect(codes.has('FORBIDDEN_BILINGUAL_DEFAULT')).toBe(true);
    expect(codes.has('FORBIDDEN_GENERIC_FLUFF')).toBe(true);
    expect(codes.has('UNKNOWN_OPERATION_KIND')).toBe(true);
  });

  it('encodes essential craft rules for negation, Persian ZWNJ, mixed bidi, and 3D playbackMode', () => {
    const editing = getCreativeSkillBody('professional-editing')!;
    expect(editing.compactCard).toContain("It didn't save the original");
    expect(editing.compactCard).toContain('اصل فایل رو عوض نمی‌کنه');

    const faWrite = getCreativeSkillBody('fa-write')!;
    expect(faWrite.compactCard).toContain('می‌شود');
    expect(faWrite.compactCard).toContain('نمی‌خواهم');
    expect(faWrite.techniques.join('\n')).toContain('\u200c');

    const rtlLayout = getCreativeSkillBody('rtl-layout')!;
    expect(rtlLayout.compactCard).toContain('JOY Media 1.2.2 را باز کن.');
    expect(rtlLayout.compactCard).toContain('In Persian, “کاغذ” means paper.');
    expect(rtlLayout.techniques.join('\n')).toContain('letter-spacing / tracking strictly at zero');

    const scene3d = getCreativeSkillBody('scene-3d-direction')!;
    expect(scene3d.compactCard).toContain('clamp');
    expect(scene3d.compactCard).toContain('hold');
    expect(scene3d.compactCard).toContain('loop');
    expect(scene3d.techniques.join('\n')).toContain('0.1%');
  });
});

describe('creative skill reference examples', () => {
  it('validates all 4 separately versioned reference examples cleanly', () => {
    expect(validateCreativeSkillExamples()).toEqual({ valid: true, errors: [] });
    expect(CREATIVE_SKILL_EXAMPLES).toHaveLength(4);
    expect(CREATIVE_SKILL_EXAMPLE_IDS).toEqual([
      'print-reveal-15s',
      'editor-pause-trim-15s',
      'folding-lamp-3d-6s',
      'multilingual-typography-suite',
    ]);

    for (const id of CREATIVE_SKILL_EXAMPLE_IDS) {
      const example = getCreativeSkillExample(id);
      expect(example).toBeDefined();
      expect(example?.examplesVersion).toBe(CREATIVE_SKILL_EXAMPLES_VERSION);
      expect(example?.reviewDate).toBe(CREATIVE_SKILL_EXAMPLES_REVIEW_DATE);
      expect(example?.defaultLanguage).toBe('en');
    }
  });

  it('captures exact frame math and proof frames for print-reveal-15s, editor-pause-trim-15s, and folding-lamp-3d-6s', () => {
    expect(PRINT_REVEAL_15S_EXAMPLE.shots).toHaveLength(5);
    expect(PRINT_REVEAL_15S_EXAMPLE.format.totalFrames).toBe(450);
    expect(PRINT_REVEAL_15S_EXAMPLE.proofFrame).toBe(390);
    expect(PRINT_REVEAL_15S_EXAMPLE.openingsComparison.map((o) => o.id)).toEqual([
      'opening-a',
      'opening-b',
    ]);
    const printTotalUs = PRINT_REVEAL_15S_EXAMPLE.shots.reduce(
      (sum, shot) => sum + shot.durationUs,
      0,
    );
    expect(printTotalUs).toBe(15_000_000);

    expect(EDITOR_PAUSE_TRIM_15S_EXAMPLE.beats).toHaveLength(5);
    expect(EDITOR_PAUSE_TRIM_15S_EXAMPLE.preservedEnglishSentence).toContain("didn't");
    expect(EDITOR_PAUSE_TRIM_15S_EXAMPLE.optionalPersianSpokenVariant).toContain('نمی‌کنه');
    const promoTotalUs = EDITOR_PAUSE_TRIM_15S_EXAMPLE.beats.reduce(
      (sum, beat) => sum + beat.durationUs,
      0,
    );
    expect(promoTotalUs).toBe(15_000_000);

    expect(FOLDING_LAMP_3D_6S_EXAMPLE.sceneSpec.playbackMode).toBe('clamp');
    expect(FOLDING_LAMP_3D_6S_EXAMPLE.sceneSpec.activeCameraNodeId).toBe('cam-side');
    expect(FOLDING_LAMP_3D_6S_EXAMPLE.sceneSpec.animationId).toBe('anim-0');
    expect(FOLDING_LAMP_3D_6S_EXAMPLE.sampleOperation.kind).toBe('scene.placeScene');
    expect(FOLDING_LAMP_3D_6S_EXAMPLE.playbackModeComparison).toHaveLength(3);
    const clampSample = FOLDING_LAMP_3D_6S_EXAMPLE.playbackModeComparison.find(
      (item) => item.mode === 'clamp',
    );
    expect(clampSample?.evaluatedSecondsByFrame).toEqual({ '0': 0, '60': 2, '120': 4, '179': 4 });
    const lampTotalUs = FOLDING_LAMP_3D_6S_EXAMPLE.beats.reduce(
      (sum, beat) => sum + beat.durationUs,
      0,
    );
    expect(lampTotalUs).toBe(6_000_000);
  });

  it('covers all 6 multilingual typography cases including English default, Persian ZWNJ, and mixed bidi strings', () => {
    const casesById = new Map(
      MULTILINGUAL_TYPOGRAPHY_SUITE_EXAMPLE.cases.map((item) => [item.caseId, item]),
    );
    expect(casesById.size).toBe(6);

    expect(casesById.get('english-only')?.needsPersianWriting).toBe(false);
    expect(casesById.get('english-only')?.needsRtlLayout).toBe(false);

    expect(casesById.get('persian-only')?.text).toBe('فکر می‌کنی رنگ بعدی چیه؟');
    expect(casesById.get('persian-only')?.baseDirection).toBe('rtl');
    expect(casesById.get('persian-only')?.needsPersianWriting).toBe(true);

    expect(casesById.get('latin-leading-persian')?.text).toBe('JOY Media 1.2.2 را باز کن.');
    expect(casesById.get('latin-leading-persian')?.baseDirection).toBe('rtl');
    expect(casesById.get('latin-leading-persian')?.needsPersianWriting).toBe(false);
    expect(casesById.get('latin-leading-persian')?.needsRtlLayout).toBe(true);

    expect(casesById.get('english-quoting-persian')?.text).toBe('In Persian, “کاغذ” means paper.');
    expect(casesById.get('english-quoting-persian')?.baseDirection).toBe('ltr');
    expect(casesById.get('english-quoting-persian')?.needsPersianWriting).toBe(false);
    expect(casesById.get('english-quoting-persian')?.needsRtlLayout).toBe(true);

    expect(casesById.get('persian-numbers-and-units')?.text).toBe('۱۲٫۵٪');
    expect(casesById.get('bilingual-title-and-lower-third')?.secondaryRegion?.baseDirection).toBe(
      'rtl',
    );
  });
});
