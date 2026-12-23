import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import test from 'node:test';

const repoRoot = new URL('../../../../', import.meta.url);
const readRepoFile = (path) => readFileSync(new URL(path, repoRoot), 'utf8');
const skill = readRepoFile('skills/joy-media-cli/SKILL.md');
const recipes = readRepoFile('skills/joy-media-cli/RECIPES.md');
const cli = readRepoFile('apps/cli/src/cli.ts');
const studio = readRepoFile('apps/cli/src/commands/studio.ts');
const machine = readRepoFile('apps/cli/src/machine-command.ts');

test('skill examples match the source-defined CLI help', () => {
  for (const [example, help] of [
    ['joy-media operations --json', "usage: 'joy-media operations [--json]'"],
    [
      'joy-media capabilities list --format json',
      "usage: 'joy-media capabilities [list|show <capability-id>] [--format json]'",
    ],
    ['joy-media schema --format json', "usage: 'joy-media schema [--format json]'"],
    [
      'joy-media skills install --local --dir <workspace> --json',
      "'joy-media skills install --local [--dir <workspace>] [--skill joy-media-desktop|joy-media-cli|joy-film-craft|joy-media-assets] [--json] | joy-media skills list [--json]'",
    ],
    [
      'joy-media mcp [--projects-root <dir>] [--output-root <dir>] [--sqlite-path <file>]',
      "usage: 'joy-media mcp [--projects-root <dir>] [--output-root <dir>] [--sqlite-path <file>]'",
    ],
    [
      'joy-media caption cues --project PROJECT_ID --clip CAPTION_CLIP_ID',
      'cues --project <id> --clip <caption-clip-id>',
    ],
    [
      'joy-media scene inspect --project PROJECT_ID',
      "usage: 'joy-media scene inspect --project <catalog-id> [scene-id]'",
    ],
    [
      'joy-media render headless --project <id>',
      'joy-media render headless --project <id> --out <file>',
    ],
    [
      'joy-media verify export PATH_TO_EXISTING_FILE.mp4 --json',
      "usage: 'joy-media verify export <file.mp4|file.mov> [--expected-frames <positive-integer>] [--json]'",
    ],
  ]) {
    assert.ok(skill.includes(example), `skill example missing: ${example}`);
    assert.ok(cli.includes(help), `CLI help no longer documents: ${help}`);
  }

  assert.match(machine, /capabilities:\s*\['list', 'show'\]/u);
  assert.match(cli, /Versioned machine output/u);
  assert.match(cli, /Offscreen MP4 encoding currently refuses 3D scene objects/u);
  assert.match(
    cli,
    /Fully decode an existing MP4 and ProRes MOV|Fully decode an existing MP4 or ProRes MOV and report stream facts/u,
  );
  assert.ok(skill.includes('encodes and fully decodes a local saved project as H.264/AAC MP4'));
  assert.match(cli, /Encode and fully decode a local saved project as H\.264\/AAC MP4/u);
  assert.ok(skill.includes('This is not an FFprobe command'));
  assert.ok(recipes.includes('joy-media skills install --local'));
  assert.ok(recipes.includes('joy-media render headless'));
  assert.ok(recipes.includes('joy-media verify export'));
  assert.ok(recipes.includes('ffprobe -v error'));
});

test('skill describes Studio as interactive and keeps scriptable speech syntax exact', () => {
  assert.ok(skill.includes('joy-media studio [--project <catalog-id>]'));
  assert.ok(skill.includes('joy-media studio speech status'));
  assert.ok(skill.includes('joy-media studio speech transcribe'));
  assert.ok(skill.includes('joy-media studio speech synthesize'));
  assert.match(cli, /joy-media studio \[--project <catalog-id>\]/u);
  assert.match(cli, /speech <status\|transcribe\|synthesize> \[options\]/u);
  assert.match(studio, /io\.input\.isTTY !== true \|\| io\.output\.isTTY !== true/u);
  assert.match(studio, /Type \/help for actions/u);
  assert.match(
    cli,
    /\['\/help, \/search, \/history, quit', 'Browse actions and session history'\]/u,
  );
  assert.ok(
    studio.indexOf("if (args[0] === 'speech')") < studio.indexOf('io.input.isTTY !== true'),
    'direct speech dispatch must remain ahead of the interactive terminal guard',
  );
});
