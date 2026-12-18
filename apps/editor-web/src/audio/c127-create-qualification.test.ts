// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runC127CreateQualificationMatrix } from './c127-create-qualification.js';

const here = dirname(fileURLToPath(import.meta.url));

describe('C127 Matrix 2: Create Hub, Media, Templates, Text, Voices, and 2A-05 Recovery', () => {
  it('passes every packaged Create, Media, Audio/Voices, and Studio Recovery clause', async () => {
    const result = await runC127CreateQualificationMatrix();
    expect(result.schema).toBe('joy-v116-c127-create-qualification/v1');
    expect(Object.entries(result.createArchitecture1a).filter(([, v]) => v === false)).toEqual([]);
    expect(Object.entries(result.mediaTemplatesText1b).filter(([, v]) => v === false)).toEqual([]);
    expect(Object.entries(result.audioVoices1c2).filter(([, v]) => v === false)).toEqual([]);
    expect(Object.entries(result.studioRecovery2a05).filter(([, v]) => v === false)).toEqual([]);
    expect(result.allPassed).toBe(true);

    // Browser-purity check: zero node:* imports in the packaged renderer module
    const src = readFileSync(join(here, 'c127-create-qualification.ts'), 'utf8');
    expect(src).not.toMatch(/from\s+['"]node:/);
  });
});
