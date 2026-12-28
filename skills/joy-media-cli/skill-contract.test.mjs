import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const fromSkill = (relativePath) => fileURLToPath(new URL(relativePath, import.meta.url));
const skill = readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8');
const recipes = readFileSync(new URL('./RECIPES.md', import.meta.url), 'utf8');
const cliSource = readFileSync(fromSkill('../../apps/cli/src/cli.ts'), 'utf8');
const machineSchema = JSON.parse(
  readFileSync(fromSkill('../../apps/cli/src/cli-machine-v1.schema.json'), 'utf8'),
);
const machineLogger = readFileSync(fromSkill('../../apps/cli/src/utils/logger.ts'), 'utf8');

test('CLI skill examples, cross-platform recipes, and machine semantics stay tied to source contracts', () => {
  assert.match(skill, /v1\.2\.3/);
  assert.match(skill, /37,771/);
  assert.match(skill, /2,477/);
  assert.match(skill, /joy-media speech status --json/);
  assert.match(skill, /joy-media speech presets/);
  assert.match(skill, /joy-media scene validate/);
  assert.match(skill, /joy-media scene write-html/);
  assert.match(skill, /joy-media project inspect <id> --compact/);
  assert.match(skill, /joy-media operations --json/);
  assert.match(skill, /joy-media capabilities list --format json/);
  assert.match(skill, /joy-media schema --format json/);
  assert.match(skill, /joy-media skills list --json/);
  assert.match(skill, /joy-media skills install --local --dir <workspace> --json/);
  assert.match(skill, /joy-media mcp/);
  assert.match(skill, /joy-media caption cues --project PROJECT_ID --clip CAPTION_CLIP_ID/);
  assert.match(skill, /joy-media scene inspect --project PROJECT_ID/);
  assert.match(skill, /joy-media render headless --project <id>/);
  assert.match(skill, /joy-media render encode --project <id>/);
  assert.match(skill, /joy-media verify export PATH_TO_EXISTING_FILE\.mp4 --json/);
  assert.match(skill, /\$LASTEXITCODE/);
  assert.match(skill, /\$\?/);
  assert.match(skill, /U\+200C/);
  assert.match(skill, /This is not an FFprobe command/);
  assert.match(skill, /Offscreen MP4 encoding currently refuses 3D scene objects/);

  assert.match(recipes, /\$LASTEXITCODE/);
  assert.match(recipes, /rc=\$\?/);
  assert.match(recipes, /joy-media skills install --local/);
  assert.match(recipes, /joy-media project create/);
  assert.match(recipes, /joy-media project inspect/);
  assert.match(recipes, /--compact/);
  assert.match(recipes, /joy-media speech status --json/);
  assert.match(recipes, /joy-media speech presets/);
  assert.match(recipes, /joy-media assets import/);
  assert.match(recipes, /joy-media edit prepare/);
  assert.match(recipes, /joy-media edit apply/);
  assert.match(recipes, /joy-media edit undo/);
  assert.match(recipes, /--expected-revision/);
  assert.match(recipes, /--idempotency-key/);
  assert.match(recipes, /joy-media caption import/);
  assert.match(recipes, /joy-media scene inspect/);
  assert.match(recipes, /joy-media scene validate/);
  assert.match(recipes, /joy-media scene write-html/);
  assert.match(recipes, /joy-media render headless/);
  assert.match(recipes, /joy-media verify export/);
  assert.match(recipes, /ffprobe -v error/);
  assert.match(recipes, /ffmpeg -v error/);
  assert.match(
    recipes,
    /Offscreen MP4 encoding \(`render encode`\) currently refuses 3D scene objects/,
  );

  assert.match(cliSource, /usage:\s+'joy-media operations \[--json\]'/);
  assert.match(cliSource, /usage:\s+'joy-media capabilities \[list\|show <capability-id>\]/);
  assert.match(cliSource, /usage:\s+'joy-media schema \[--format json\]'/);
  assert.match(cliSource, /usage:\s+'joy-media verify export <file\.mp4\|file\.mov>/);
  assert.match(cliSource, /usage:\s+'joy-media speech <status\|presets\|transcribe\|synthesize/);
  assert.match(cliSource, /'validate <file-or-dir-or-payload\.json> \[--json\]'/);
  assert.match(cliSource, /'inspect <id\|file\.json> \[--compact \[--budget 4k\|standard\]\]'/);
  assert.match(cliSource, /render headless --project <id>/);
  assert.match(cliSource, /joy-media skills install --local/);
  assert.match(cliSource, /joy-media mcp/);
  assert.match(cliSource, /Fully decode an existing MP4/);
  assert.match(cliSource, /Offscreen MP4 encoding currently refuses 3D scene objects/);
  assert.deepEqual(machineSchema.properties.schemaVersion, { const: 1 });
  assert.deepEqual(machineSchema.properties.type.enum, [
    'started',
    'progress',
    'approval_required',
    'completed',
    'failed',
    'cancelled',
  ]);
  assert.match(machineLogger, /STDOUT IS RESERVED FOR THE COMMAND'S JSON/);
  assert.match(machineLogger, /console\.error\(forStream\(line, process\.stderr\)\)/);
});
