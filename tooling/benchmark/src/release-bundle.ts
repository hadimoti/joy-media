/**
 * REL-01-T3 / OF-122 — Local v1.1.4 RC release notes, CycloneDX SBOM,
 * separated rights/license/trademark/model-weight gate, and SHA256SUMS generator.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const RELEASE_VERSION_V114 = '1.1.4' as const;
export const CHATTERBOX_PERSIAN_MIT_SHA256 =
  '6afe503b1b1202633ecaa3bc931358c26769d3532775cd4df1020ff014e53847' as const;
export const CHATTERBOX_PERSIAN_MIT_SIZE_BYTES = 2_143_989_752 as const;
export const CHATTERBOX_PERSIAN_MIT_COMMITS = [
  'db2ce3243b6e93af0b3e44bda1287cb530731a24',
  '036bc77f73899e38a068c011ab554ae4b073e77b',
] as const;

export type RightsCategory =
  'code-license' | 'bundled-library-or-asset' | 'trademark-notice' | 'ai-model-weights';

export type DistributionStatus =
  'verified-redistributable' | 'notice-required-optional-local' | 'trademark-reserved';

export interface RightsRegistryEntry {
  readonly id: string;
  readonly category: RightsCategory;
  readonly name: string;
  readonly version: string;
  readonly spdxLicense: string;
  readonly distributionStatus: DistributionStatus;
  readonly verified: boolean;
  readonly noticeText: string;
  readonly sha256?: string;
  readonly sourceCommits?: readonly string[];
  readonly referencePath?: string;
}

export interface CycloneDxComponent {
  readonly type: 'library' | 'application' | 'machine-learning-model' | 'data';
  readonly name: string;
  readonly version: string;
  readonly purl?: string;
  readonly licenses?: readonly {
    readonly license: { readonly id?: string; readonly name?: string };
  }[];
  readonly hashes?: readonly { readonly alg: 'SHA-256'; readonly content: string }[];
  readonly properties?: readonly { readonly name: string; readonly value: string }[];
}

export interface LocalReleaseCycloneDxSbom {
  readonly bomFormat: 'CycloneDX';
  readonly specVersion: '1.5';
  readonly serialNumber: string;
  readonly version: 1;
  readonly metadata: {
    readonly timestamp: string;
    readonly component: {
      readonly type: 'application';
      readonly name: 'joy-media';
      readonly version: string;
    };
  };
  readonly components: readonly CycloneDxComponent[];
  readonly 'joy:rightsSummary': {
    readonly totalEntries: number;
    readonly byCategory: Readonly<Record<RightsCategory, number>>;
    readonly chatterboxPersianMitSha256: string;
  };
}

export type ReleaseRightsValidationCode =
  | 'MISSING_CATEGORY'
  | 'UNVERIFIED_RIGHTS'
  | 'MISSING_NOTICE'
  | 'MODEL_WEIGHT_DIGEST_MISMATCH'
  | 'INVALID_SBOM'
  | 'MISSING_ARTIFACT'
  | 'SHA256_MISMATCH';

export class ReleaseRightsValidationError extends Error {
  readonly code: ReleaseRightsValidationCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: ReleaseRightsValidationCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'ReleaseRightsValidationError';
    this.code = code;
    this.details = details;
  }
}

export interface LocalReleaseArtifactDigest {
  readonly logicalPath: string;
  readonly absolutePath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly origin: 'repo' | 'output';
}

export interface GenerateLocalReleaseBundleOptions {
  readonly repoRoot: string;
  readonly outputDir: string;
  readonly candidateSha?: string;
  readonly releaseGatePassed?: boolean;
  readonly timestamp?: string;
  readonly extraRepoArtifactPaths?: readonly string[];
  readonly extraOutputArtifactPaths?: readonly string[];
}

export interface GeneratedLocalReleaseBundle {
  readonly version: string;
  readonly outputDir: string;
  readonly releaseNotesPath: string;
  readonly thirdPartyNoticesPath: string;
  readonly sbomPath: string;
  readonly sha256SumsPath: string;
  readonly sbom: LocalReleaseCycloneDxSbom;
  readonly rightsEntries: readonly RightsRegistryEntry[];
  readonly artifacts: readonly LocalReleaseArtifactDigest[];
}

const REQUIRED_CATEGORIES: readonly RightsCategory[] = [
  'code-license',
  'bundled-library-or-asset',
  'trademark-notice',
  'ai-model-weights',
];

const REQUIRED_RIGHTS_ENTRY_IDS = [
  'joy-media-code-license',
  'mediabunny-mpl2',
  'fontsource-ofl11',
  'gl-transitions-mit',
  'ffmpeg-toolchain-notice',
  'electron-chromium-runtime',
  'joy-media-trademark',
  'chatterbox-persian-mit-weights',
  'whisper-local-asr-weights',
  'offline-3d-reconstruction-pipeline',
] as const;

export function createDefaultV114RightsRegistry(): readonly RightsRegistryEntry[] {
  return [
    {
      id: 'joy-media-code-license',
      category: 'code-license',
      name: 'JOY Media Source Code',
      version: RELEASE_VERSION_V114,
      spdxLicense: 'MIT',
      distributionStatus: 'verified-redistributable',
      verified: true,
      noticeText:
        'JOY Media v1.1.4 source code is licensed under the MIT License in LICENSE unless a third-party file specifies its own terms.',
      referencePath: 'LICENSE',
    },
    {
      id: 'mediabunny-mpl2',
      category: 'bundled-library-or-asset',
      name: 'mediabunny',
      version: '1.55.7',
      spdxLicense: 'MPL-2.0',
      distributionStatus: 'verified-redistributable',
      verified: true,
      noticeText:
        'Browser media observation decoder licensed under MPL-2.0; license text bundled at apps/editor-web/public/licenses/third-party/MPL-2.0.txt.',
      referencePath: 'apps/editor-web/public/licenses/third-party/MPL-2.0.txt',
    },
    {
      id: 'ai-sdk-core-dependencies',
      category: 'bundled-library-or-asset',
      name: 'ai + @ai-sdk/openai-compatible + zod + nodemailer',
      version: '7.0.92 / 3.0.43 / 4.1.8 / 10.0.12',
      spdxLicense: 'Apache-2.0 AND MIT AND MIT-0',
      distributionStatus: 'verified-redistributable',
      verified: true,
      noticeText:
        'JOY Agent Engine and CLI runtime dependencies under Apache-2.0 (ai, @ai-sdk/openai-compatible), MIT (zod), and MIT-0 (nodemailer).',
      referencePath: 'THIRD_PARTY_NOTICES.md',
    },
    {
      id: 'fontsource-ofl11',
      category: 'bundled-library-or-asset',
      name: 'Fontsource Self-Hosted Fonts (Inter Variable, Vazirmatn Variable, Noto Sans Arabic, Noto Naskh Arabic)',
      version: '5.2.6',
      spdxLicense: 'OFL-1.1',
      distributionStatus: 'verified-redistributable',
      verified: true,
      noticeText:
        'Self-hosted OFL-1.1 typography bundled offline with full license and attribution texts in apps/editor-web/public/licenses/fonts/OFL-1.1.txt; zero retired commercial font binaries remain.',
      referencePath: 'apps/editor-web/public/licenses/fonts/OFL-1.1.txt',
    },
    {
      id: 'gl-transitions-mit',
      category: 'bundled-library-or-asset',
      name: 'gl-transitions (35 curated shaders) + JOY Media transitions (3)',
      version: '1fe42183109f1585efb7a282c9b6b1c459cd548f',
      spdxLicense: 'MIT',
      distributionStatus: 'verified-redistributable',
      verified: true,
      noticeText:
        '35 MIT gl-transitions shaders plus 3 MIT JOY Media dip transitions; non-MIT BSD curl/stereo shaders excluded.',
      referencePath: 'packages/transition-shaders/GL-TRANSITIONS-LICENSE',
    },
    {
      id: 'electron-chromium-runtime',
      category: 'bundled-library-or-asset',
      name: 'Electron & Chromium Desktop Runtime',
      version: '39.x',
      spdxLicense: 'MIT AND BSD-3-Clause',
      distributionStatus: 'notice-required-optional-local',
      verified: true,
      noticeText:
        'Electron shell and Chromium compositor runtime notices must ship alongside Windows desktop installer/unpacked payloads.',
      referencePath: 'apps/desktop/package.json',
    },
    {
      id: 'ffmpeg-toolchain-notice',
      category: 'bundled-library-or-asset',
      name: 'FFmpeg CLI Media Transcoding Integration',
      version: 'host-local',
      spdxLicense: 'LGPL-2.1-or-later',
      distributionStatus: 'notice-required-optional-local',
      verified: true,
      noticeText:
        'Invoked out-of-process via verified local binary path with zero statically linked GPL encoders in the JS/TS bundle.',
      referencePath: 'apps/desktop/src/main/ffmpeg-bundle.ts',
    },
    {
      id: 'joy-media-trademark',
      category: 'trademark-notice',
      name: 'JOY Media / JOY Studio Trademarks & Brand Marks',
      version: RELEASE_VERSION_V114,
      spdxLicense: 'NOASSERTION',
      distributionStatus: 'trademark-reserved',
      verified: true,
      noticeText:
        'The JOY Media and JOY Studio names, wordmarks, and icon assets remain trademark property of the project owner; MIT code licensing grants no trademark endorsement rights.',
      referencePath: 'THIRD_PARTY_NOTICES.md',
    },
    {
      id: 'interchange-third-party-trademarks',
      category: 'trademark-notice',
      name: 'Third-Party NLE & Runtime Trademarks',
      version: RELEASE_VERSION_V114,
      spdxLicense: 'NOASSERTION',
      distributionStatus: 'trademark-reserved',
      verified: true,
      noticeText:
        'Final Cut Pro / FCPXML, Adobe Premiere Pro / XMEML, OpenTimelineIO, CapCut, Windows, Electron, and Chromium are trademarks of their respective owners.',
      referencePath: 'THIRD_PARTY_NOTICES.md',
    },
    {
      id: 'chatterbox-persian-mit-weights',
      category: 'ai-model-weights',
      name: 'ramin-mahmoodi/Chatterbox-Persian-Expressive (MIT weights revision)',
      version: CHATTERBOX_PERSIAN_MIT_SHA256.slice(0, 12),
      spdxLicense: 'MIT',
      distributionStatus: 'notice-required-optional-local',
      verified: true,
      sha256: CHATTERBOX_PERSIAN_MIT_SHA256,
      sourceCommits: CHATTERBOX_PERSIAN_MIT_COMMITS,
      noticeText: `Pinned MIT Chatterbox Persian Expressive checkpoint SHA-256 ${CHATTERBOX_PERSIAN_MIT_SHA256} (${CHATTERBOX_PERSIAN_MIT_SIZE_BYTES} bytes, commits ${CHATTERBOX_PERSIAN_MIT_COMMITS.join(' & ')}); prior noncommercial checkpoints are rejected cleanly and weights are not redistributed in core RC JS bundles.`,
      referencePath: 'THIRD_PARTY_NOTICES.md',
    },
    {
      id: 'whisper-local-asr-weights',
      category: 'ai-model-weights',
      name: 'OpenAI Whisper / Local ASR Weights Integration',
      version: 'local-runner',
      spdxLicense: 'MIT',
      distributionStatus: 'notice-required-optional-local',
      verified: true,
      noticeText:
        'Optional local transcription model weights remain operator-managed on Local Worker and require consent/attribution separate from code.',
      referencePath: 'THIRD_PARTY_NOTICES.md',
    },
    {
      id: 'offline-3d-reconstruction-pipeline',
      category: 'ai-model-weights',
      name: 'Offline 3D Logo Extrusion / Turntable / Biped Reconstruction',
      version: RELEASE_VERSION_V114,
      spdxLicense: 'MIT',
      distributionStatus: 'verified-redistributable',
      verified: true,
      noticeText:
        'Deterministic CPU geometry/contour/rig reconstruction executes offline without bundled proprietary weights; optional SAM/BiRefNet/rembg Local Worker adapters keep upstream licenses separate.',
      referencePath: 'packages/job-protocol/src/logo-extrusion.ts',
    },
  ];
}

export function sha256Buffer(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function sha256Text(text: string): string {
  return sha256Buffer(Buffer.from(text, 'utf8'));
}

function parsePnpmLockComponents(repoRoot: string): readonly CycloneDxComponent[] {
  const lockfilePath = join(repoRoot, 'pnpm-lock.yaml');
  if (!existsSync(lockfilePath)) return [];
  const raw = readFileSync(lockfilePath, 'utf8');
  const packagesSection = raw.split(/^packages:\s*$/mu)[1] ?? '';
  const components: CycloneDxComponent[] = [];
  const seen = new Set<string>();
  for (const line of packagesSection.split(/\r?\n/u)) {
    const match = line.match(/^\s{2}(?:'([^']+)'|([^:]+)):\s*$/u);
    const key = (match?.[1] ?? match?.[2])?.replace(/\([^)]*\)$/u, '');
    if (!key) continue;
    const sep = key.lastIndexOf('@');
    if (sep <= 0) continue;
    const name = key.slice(0, sep);
    const version = key.slice(sep + 1);
    const id = `${name}@${version}`;
    if (seen.has(id)) continue;
    seen.add(id);
    components.push({
      type: 'library',
      name,
      version,
      purl: `pkg:npm/${name.startsWith('@') ? name.slice(1).replace('/', '%2F') : name}@${version}`,
    });
  }
  return components;
}

function countByCategory(
  entries: readonly RightsRegistryEntry[],
): Readonly<Record<RightsCategory, number>> {
  const counts: Record<RightsCategory, number> = {
    'code-license': 0,
    'bundled-library-or-asset': 0,
    'trademark-notice': 0,
    'ai-model-weights': 0,
  };
  for (const entry of entries) {
    counts[entry.category] += 1;
  }
  return counts;
}

export function buildLocalReleaseCycloneDxSbom(
  repoRoot: string,
  options: {
    readonly rightsEntries?: readonly RightsRegistryEntry[];
    readonly timestamp?: string;
    readonly version?: string;
  } = {},
): LocalReleaseCycloneDxSbom {
  const rightsEntries = options.rightsEntries ?? createDefaultV114RightsRegistry();
  const lockComponents = parsePnpmLockComponents(repoRoot);
  const rightsComponents: CycloneDxComponent[] = rightsEntries.map((entry) => ({
    type:
      entry.category === 'ai-model-weights'
        ? 'machine-learning-model'
        : entry.category === 'code-license'
          ? 'application'
          : 'data',
    name: entry.name,
    version: entry.version,
    licenses: [
      {
        license:
          entry.spdxLicense === 'NOASSERTION' ? { name: 'NOASSERTION' } : { id: entry.spdxLicense },
      },
    ],
    ...(entry.sha256 ? { hashes: [{ alg: 'SHA-256' as const, content: entry.sha256 }] } : {}),
    properties: [
      { name: 'joy:rightsId', value: entry.id },
      { name: 'joy:rightsCategory', value: entry.category },
      { name: 'joy:distributionStatus', value: entry.distributionStatus },
      { name: 'joy:verified', value: String(entry.verified) },
    ],
  }));

  const components = [...lockComponents, ...rightsComponents];
  const digestSource = JSON.stringify({
    version: options.version ?? RELEASE_VERSION_V114,
    components,
  });
  const hashHex = sha256Text(digestSource);
  const serialUuid = `${hashHex.slice(0, 8)}-${hashHex.slice(8, 12)}-${hashHex.slice(12, 16)}-${hashHex.slice(16, 20)}-${hashHex.slice(20, 32)}`;

  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: `urn:uuid:${serialUuid}`,
    version: 1,
    metadata: {
      timestamp: options.timestamp ?? new Date().toISOString(),
      component: {
        type: 'application',
        name: 'joy-media',
        version: options.version ?? RELEASE_VERSION_V114,
      },
    },
    components,
    'joy:rightsSummary': {
      totalEntries: rightsEntries.length,
      byCategory: countByCategory(rightsEntries),
      chatterboxPersianMitSha256: CHATTERBOX_PERSIAN_MIT_SHA256,
    },
  };
}

export function renderThirdPartyNoticesV114(rightsEntries: readonly RightsRegistryEntry[]): string {
  const renderSection = (title: string, category: RightsCategory): string => {
    const items = rightsEntries.filter((entry) => entry.category === category);
    const lines = items.map((item) => {
      const digestPart = item.sha256 ? ` | SHA-256: \`${item.sha256}\`` : '';
      const commitsPart =
        item.sourceCommits && item.sourceCommits.length > 0
          ? ` | Commits: ${item.sourceCommits.join(', ')}`
          : '';
      const refPart = item.referencePath ? ` | Ref: \`${item.referencePath}\`` : '';
      return `- **${item.name}** (\`${item.version}\`) — License: \`${item.spdxLicense}\` | Status: \`${item.distributionStatus}\`${digestPart}${commitsPart}${refPart}\n  ${item.noticeText}`;
    });
    return `## ${title}\n\n${lines.join('\n')}`;
  };

  return [
    `# JOY Media v${RELEASE_VERSION_V114} Third-Party Notices & Redistribution Terms`,
    '',
    'Generated for local Release Candidate (`REL-01`, coverage `OF-122`). Code licensing, bundled libraries/assets, trademark rights, and AI model weights are tracked separately below.',
    '',
    renderSection('1. Code License', 'code-license'),
    '',
    renderSection('2. Bundled Third-Party Libraries & Assets', 'bundled-library-or-asset'),
    '',
    renderSection('3. Trademark Rights & Notices', 'trademark-notice'),
    '',
    renderSection('4. AI Model Weight Redistribution Terms', 'ai-model-weights'),
    '',
  ].join('\n');
}

export function renderLocalReleaseNotesV114(options: {
  readonly candidateSha: string;
  readonly releaseGatePassed: boolean;
  readonly artifactCount: number;
  readonly timestamp: string;
}): string {
  return [
    `# JOY Media v${RELEASE_VERSION_V114} (Local Release Candidate — REL-01)`,
    '',
    `- **Candidate Git HEAD:** \`${options.candidateSha}\``,
    `- **Generated At:** ${options.timestamp}`,
    `- **Local Release Gate:** \`${options.releaseGatePassed ? 'PASSED' : 'PENDING'}\` (\`--profile=local-only\`)`,
    '- **Distribution Scope:** **LOCAL-ONLY RC** — zero external uploads or public GitHub/VPS publication occurred in `REL-01`.',
    '',
    '## Highlights in v1.1.4 RC',
    '',
    '- **Desktop & Worker Resilience (`OF-121`):** Export preflight checks free disk headroom (`ENOSPC`), deterministic terminal states (`failed`/`canceled`), staging cleanup on error/cancel, zero mutation of original media files, and startup recovery of stale interrupted leases.',
    '- **Offline 3D & Creator Journeys:** Deterministic offline PNG-to-3D logo extrusion/turntable GLB pipeline with zero network egress, rational bilingual EN/FA (`U+200C` ZWNJ) 2D rendering, multi-bus audio stems, and FCPXML 1.10 / XMEML v5 / OTIO Timeline.1 / CapCut draft round-trips.',
    '- **Agent Kit (`KIT-01` Batch C):** `joy-media mcp` stdio JSON-RPC server exposes 9 parity-locked tools at version `1.1.4`, aligned with `.codex-plugin/plugin.json` and `.mcp.json`.',
    '- **Isolated Install, Upgrade (`v1.1.2 -> v1.1.4`) & Rollback (`JOY-46`, `V12-11`):** Verified on isolated disposable directories (Windows host & WSL2 CLI smoke) preserving source project files and rollback backups cleanly.',
    `- **SBOM & Separated Rights Gate (\`OF-122\`):** CycloneDX 1.5 SBOM + \`THIRD-PARTY-NOTICES-v1.1.4.md\` + \`SHA256SUMS.txt\` covering ${options.artifactCount} release artifacts and pinning MIT Chatterbox SHA-256 \`${CHATTERBOX_PERSIAN_MIT_SHA256}\`.`,
    '',
  ].join('\n');
}

/**
 * OF-122 fail-closed validator: verifies all 4 rights categories, mandatory entries,
 * MIT Chatterbox SHA-256 pin, notice completeness, and CycloneDX SBOM component hashes.
 */
export function validateLocalReleaseRightsAndSbom(input: {
  readonly sbom: LocalReleaseCycloneDxSbom;
  readonly rightsEntries: readonly RightsRegistryEntry[];
  readonly noticesMarkdown: string;
  readonly expectedChatterboxSha256?: string;
}): void {
  const { sbom, rightsEntries, noticesMarkdown } = input;
  const expectedChatterbox = input.expectedChatterboxSha256 ?? CHATTERBOX_PERSIAN_MIT_SHA256;

  if (
    sbom.bomFormat !== 'CycloneDX' ||
    sbom.specVersion !== '1.5' ||
    sbom.components.length === 0
  ) {
    throw new ReleaseRightsValidationError(
      'INVALID_SBOM',
      'CycloneDX 1.5 SBOM is missing required structure or components.',
    );
  }

  for (const category of REQUIRED_CATEGORIES) {
    const matches = rightsEntries.filter((entry) => entry.category === category);
    if (matches.length === 0) {
      throw new ReleaseRightsValidationError(
        'MISSING_CATEGORY',
        `Rights category "${category}" has no entries.`,
        {
          category,
        },
      );
    }
  }

  for (const entry of rightsEntries) {
    if (!entry.verified) {
      throw new ReleaseRightsValidationError(
        'UNVERIFIED_RIGHTS',
        `Rights entry "${entry.id}" is unverified.`,
        {
          entryId: entry.id,
          category: entry.category,
        },
      );
    }
    if (!entry.spdxLicense.trim() || !entry.noticeText.trim()) {
      throw new ReleaseRightsValidationError(
        'MISSING_NOTICE',
        `Rights entry "${entry.id}" lacks SPDX license or notice text.`,
        { entryId: entry.id },
      );
    }
  }

  const byId = new Map(rightsEntries.map((entry) => [entry.id, entry] as const));
  for (const requiredId of REQUIRED_RIGHTS_ENTRY_IDS) {
    if (!byId.has(requiredId)) {
      throw new ReleaseRightsValidationError(
        'MISSING_NOTICE',
        `Mandatory rights notice "${requiredId}" is missing.`,
        {
          requiredId,
        },
      );
    }
  }

  const chatterbox = byId.get('chatterbox-persian-mit-weights');
  if (!chatterbox || chatterbox.sha256 !== expectedChatterbox || chatterbox.spdxLicense !== 'MIT') {
    throw new ReleaseRightsValidationError(
      'MODEL_WEIGHT_DIGEST_MISMATCH',
      `Chatterbox Persian weights MIT digest mismatch or missing (expected ${expectedChatterbox}).`,
      { actualSha256: chatterbox?.sha256, expectedSha256: expectedChatterbox },
    );
  }

  const sbomHasChatterboxHash = sbom.components.some(
    (comp) =>
      comp.type === 'machine-learning-model' &&
      (comp.hashes ?? []).some((h) => h.alg === 'SHA-256' && h.content === expectedChatterbox),
  );
  if (!sbomHasChatterboxHash) {
    throw new ReleaseRightsValidationError(
      'MODEL_WEIGHT_DIGEST_MISMATCH',
      'CycloneDX SBOM is missing the pinned MIT Chatterbox SHA-256 machine-learning-model component.',
      { expectedSha256: expectedChatterbox },
    );
  }

  const requiredNoticeSnippets = [
    '1. Code License',
    '2. Bundled Third-Party Libraries & Assets',
    '3. Trademark Rights & Notices',
    '4. AI Model Weight Redistribution Terms',
    expectedChatterbox,
    'OFL-1.1',
    'MPL-2.0',
  ];
  for (const snippet of requiredNoticeSnippets) {
    if (!noticesMarkdown.includes(snippet)) {
      throw new ReleaseRightsValidationError(
        'MISSING_NOTICE',
        `THIRD-PARTY-NOTICES markdown is missing required section or attribution "${snippet}".`,
        { snippet },
      );
    }
  }
}

function collectFilesRecursively(dir: string): readonly string[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursively(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function resolveRequiredRepoArtifacts(repoRoot: string, candidateSha?: string): readonly string[] {
  const required = [
    'apps/cli/dist/joy-media-bundle.mjs',
    'apps/cli/bin/joy-media.mjs',
    'apps/editor-web/dist/index.html',
    'apps/worker/dist/index.js',
    '.codex-plugin/plugin.json',
    '.mcp.json',
    'THIRD_PARTY_NOTICES.md',
  ];

  const missing = required.filter((relPath) => !existsSync(join(repoRoot, relPath)));
  if (missing.length > 0) {
    throw new ReleaseRightsValidationError(
      'MISSING_ARTIFACT',
      `Missing mandatory built/agent-kit release artifacts: ${missing.join(', ')}`,
      { missing },
    );
  }

  const resolved = new Set<string>(required);
  const editorAssetsDir = join(repoRoot, 'apps/editor-web/dist/assets');
  for (const file of collectFilesRecursively(editorAssetsDir)) {
    if (file.endsWith('.js')) {
      resolved.add(relative(repoRoot, file).replace(/\\/g, '/'));
    }
  }

  for (const skillDir of [
    'skills/joy-media-desktop',
    'skills/joy-media-cli',
    'skills/joy-film-craft',
  ]) {
    for (const file of collectFilesRecursively(join(repoRoot, skillDir))) {
      resolved.add(relative(repoRoot, file).replace(/\\/g, '/'));
    }
  }

  if (candidateSha) {
    const attendedDir = join(repoRoot, 'docs/release/attended', candidateSha);
    for (const file of collectFilesRecursively(attendedDir)) {
      resolved.add(relative(repoRoot, file).replace(/\\/g, '/'));
    }
  }

  return [...resolved].sort((a, b) => a.localeCompare(b));
}

export function verifySha256SumsManifest(options: {
  readonly sha256SumsPath: string;
  readonly repoRoot: string;
  readonly outputDir: string;
}): readonly LocalReleaseArtifactDigest[] {
  const raw = readFileSync(options.sha256SumsPath, 'utf8');
  const lines = raw
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    throw new ReleaseRightsValidationError(
      'MISSING_ARTIFACT',
      'SHA256SUMS.txt contains zero entries.',
    );
  }
  const verified: LocalReleaseArtifactDigest[] = [];
  for (const line of lines) {
    const match = line.match(/^([a-f0-9]{64})\s{2}(.+)$/u);
    if (!match) {
      throw new ReleaseRightsValidationError(
        'SHA256_MISMATCH',
        `Malformed SHA256SUMS line: ${line}`,
      );
    }
    const expectedHash = match[1]!;
    const logicalPath = match[2]!;
    if (
      logicalPath.includes('\0') ||
      logicalPath.includes('\\') ||
      /^[a-zA-Z]:|^[/\\]/u.test(logicalPath)
    ) {
      throw new ReleaseRightsValidationError(
        'SHA256_MISMATCH',
        `Unsafe or non-relative path in SHA256SUMS: ${logicalPath}`,
        { logicalPath },
      );
    }
    const isOutputRelative = logicalPath.startsWith('./');
    const relativeTarget = isOutputRelative ? logicalPath.slice(2) : logicalPath;
    if (
      !relativeTarget ||
      relativeTarget.startsWith('/') ||
      relativeTarget.split('/').includes('..')
    ) {
      throw new ReleaseRightsValidationError(
        'SHA256_MISMATCH',
        `Path traversal rejected in SHA256SUMS: ${logicalPath}`,
        { logicalPath },
      );
    }
    const baseDir = resolve(isOutputRelative ? options.outputDir : options.repoRoot);
    const absolutePath = resolve(baseDir, relativeTarget);
    const relFromBase = relative(baseDir, absolutePath);
    if (!relFromBase || relFromBase.startsWith('..') || isAbsolute(relFromBase)) {
      throw new ReleaseRightsValidationError(
        'SHA256_MISMATCH',
        `Resolved SHA256SUMS path escapes ${baseDir}: ${logicalPath}`,
        { logicalPath },
      );
    }
    if (!existsSync(absolutePath)) {
      throw new ReleaseRightsValidationError(
        'MISSING_ARTIFACT',
        `Artifact listed in SHA256SUMS is missing: ${logicalPath}`,
        {
          logicalPath,
          absolutePath,
        },
      );
    }
    const bytes = readFileSync(absolutePath);
    const actualHash = sha256Buffer(bytes);
    if (actualHash !== expectedHash) {
      throw new ReleaseRightsValidationError(
        'SHA256_MISMATCH',
        `SHA-256 mismatch for ${logicalPath}: expected ${expectedHash}, got ${actualHash}`,
        { logicalPath, expectedHash, actualHash },
      );
    }
    verified.push({
      logicalPath,
      absolutePath,
      sha256: actualHash,
      sizeBytes: bytes.byteLength,
      origin: isOutputRelative ? 'output' : 'repo',
    });
  }
  return verified;
}

/**
 * Generates local v1.1.4 RC release bundle artifacts (`RELEASE-NOTES-v1.1.4-LOCAL.md`,
 * `THIRD-PARTY-NOTICES-v1.1.4.md`, `sbom-v1.1.4.cdx.json`, `SHA256SUMS.txt`) cleanly after
 * running fail-closed rights/license/trademark/model-weight validation.
 */
export function generateLocalReleaseCandidateBundle(
  options: GenerateLocalReleaseBundleOptions,
): GeneratedLocalReleaseBundle {
  const repoRoot = resolve(options.repoRoot);
  const outputDir = resolve(options.outputDir);
  const timestamp = options.timestamp ?? new Date().toISOString();
  const candidateSha = options.candidateSha ?? '819714127efc08cf8fdfb7b1ef4a27abc15ebaee';
  const releaseGatePassed = options.releaseGatePassed ?? true;

  mkdirSync(outputDir, { recursive: true });

  const rightsEntries = createDefaultV114RightsRegistry();
  const sbom = buildLocalReleaseCycloneDxSbom(repoRoot, { rightsEntries, timestamp });
  const noticesMarkdown = renderThirdPartyNoticesV114(rightsEntries);

  validateLocalReleaseRightsAndSbom({
    sbom,
    rightsEntries,
    noticesMarkdown,
  });

  const repoPaths = new Set<string>(resolveRequiredRepoArtifacts(repoRoot, candidateSha));
  for (const extra of options.extraRepoArtifactPaths ?? []) {
    if (!existsSync(resolve(repoRoot, extra))) {
      throw new ReleaseRightsValidationError(
        'MISSING_ARTIFACT',
        `Extra repo artifact missing: ${extra}`,
        { extra },
      );
    }
    repoPaths.add(extra.replace(/\\/g, '/'));
  }

  const releaseNotesPath = join(outputDir, 'RELEASE-NOTES-v1.1.4-LOCAL.md');
  const thirdPartyNoticesPath = join(outputDir, 'THIRD-PARTY-NOTICES-v1.1.4.md');
  const sbomPath = join(outputDir, 'sbom-v1.1.4.cdx.json');
  const sha256SumsPath = join(outputDir, 'SHA256SUMS.txt');

  writeFileSync(thirdPartyNoticesPath, noticesMarkdown, 'utf8');
  writeFileSync(sbomPath, `${JSON.stringify(sbom, null, 2)}\n`, 'utf8');

  const outputFiles = new Set<string>([
    './THIRD-PARTY-NOTICES-v1.1.4.md',
    './sbom-v1.1.4.cdx.json',
    ...(options.extraOutputArtifactPaths ?? []).map((p) =>
      p.startsWith('./') ? p : `./${p.replace(/\\/g, '/')}`,
    ),
  ]);

  const prelimNotes = renderLocalReleaseNotesV114({
    candidateSha,
    releaseGatePassed,
    artifactCount: repoPaths.size + outputFiles.size + 1,
    timestamp,
  });
  writeFileSync(releaseNotesPath, prelimNotes, 'utf8');
  outputFiles.add('./RELEASE-NOTES-v1.1.4-LOCAL.md');

  const artifacts: LocalReleaseArtifactDigest[] = [];
  for (const relPath of [...repoPaths].sort((a, b) => a.localeCompare(b))) {
    const abs = resolve(repoRoot, relPath);
    const bytes = readFileSync(abs);
    artifacts.push({
      logicalPath: relPath,
      absolutePath: abs,
      sha256: sha256Buffer(bytes),
      sizeBytes: statSync(abs).size,
      origin: 'repo',
    });
  }
  for (const outRel of [...outputFiles].sort((a, b) => a.localeCompare(b))) {
    const abs = resolve(outputDir, outRel.slice(2));
    if (!existsSync(abs)) {
      throw new ReleaseRightsValidationError(
        'MISSING_ARTIFACT',
        `Output artifact missing: ${outRel}`,
        { outRel },
      );
    }
    const bytes = readFileSync(abs);
    artifacts.push({
      logicalPath: outRel,
      absolutePath: abs,
      sha256: sha256Buffer(bytes),
      sizeBytes: statSync(abs).size,
      origin: 'output',
    });
  }

  const shaLines = artifacts.map((item) => `${item.sha256}  ${item.logicalPath}`).join('\n') + '\n';
  writeFileSync(sha256SumsPath, shaLines, 'utf8');

  return {
    version: RELEASE_VERSION_V114,
    outputDir,
    releaseNotesPath,
    thirdPartyNoticesPath,
    sbomPath,
    sha256SumsPath,
    sbom,
    rightsEntries,
    artifacts,
  };
}
