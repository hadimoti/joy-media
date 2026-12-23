/**
 * Authoritative host execution reporting and reply-composition boundary.
 *
 * Cleanly separates:
 *  1. Host-recorded execution facts (`CodingExecutionReport` and `report.summary`).
 *  2. Deterministic host-rendered verification results (never overridden by model prose).
 *  3. Optional non-verification implementation notes (strictly separated, fail-closed).
 *
 * Design invariant:
 *  - Only host execution records determine what commands ran, their scope, cwd, exit codes,
 *    test counts, and verification status.
 *  - On verified turns (`composeVerifiedFullReply`), the authoritative host result (`report.summary`
 *    or locally rendered validated `checkIds`) is ALWAYS emitted verbatim. Model prose can never
 *    replace or contradict it, and any sentence touching verification/checks/commands/status/counts
 *    or unmodified paths is dropped rather than heuristically judged true or false.
 *  - Ordinary conversations, explanations, planning, and creative discussions that do not run or
 *    request verification bypass `composeVerifiedFullReply` entirely and remain natural.
 */
import {
  isEffectivePassingCheck,
  isZeroTestDiscoveryCheck,
  normalizeRelativeCwd,
  type CodingCheckCategory,
  type CodingExecutionReport,
  type CodingFailedMutationRecord,
  type CodingParsedTestCounts,
  type CodingVerificationCheckRecord,
  type CodingVerificationScope,
  type CodingVerificationStatus,
} from './verification-evidence.js';

export const MAX_FACTUAL_SUMMARY_CHARS = 400;

export interface CodingExecutionStateSnapshot {
  readonly editRevision: number;
  readonly changedFiles: readonly string[];
  readonly failedMutations: readonly CodingFailedMutationRecord[];
  readonly unresolvedFailures: readonly CodingVerificationCheckRecord[];
  readonly verificationChecks: readonly CodingVerificationCheckRecord[];
  readonly requestedChecks: readonly CodingCheckCategory[];
}

const CLAUSE_NEGATION_RE =
  /\b(?:not|never|isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t|didn['’]?t|did\s+not|doesn['’]?t|does\s+not|haven['’]?t|have\s+not|hasn['’]?t|has\s+not|can['’]?t|cannot|couldn['’]?t|could\s+not|won['’]?t|will\s+not|failed\s+to|unable\s+to)\b/i;

/**
 * Explicit non-execution statements that honestly disclose a check did NOT run (e.g.
 * "Lint was not run.", "Did not run typecheck.", "لینت اجرا نشد."). Intentionally excludes
 * "no errors" / "0 errors" / "بدون خطا" so positive claims using "no"/"zero" cannot bypass.
 */
const EXPLICIT_NON_EXECUTION_RE =
  /\b(?:(?:was|were|is|are|has|have|had)\s+(?:not|never)\s+(?:been\s+)?(?:run|executed|checked|tested|verified|invoked|performed)|(?:did|do|does)\s+not\s+(?:run|execute|check|test|verify)|(?:didn['’]?t|wasn['’]?t|weren['’]?t|haven['’]?t|hasn['’]?t)\s+(?:been\s+)?(?:run|execute|executed|check|checked|test|tested|verify|verified)|(?:not|never)\s+(?:yet\s+)?(?:run|executed|checked|tested|verified)|unrun|unverified|skipped\s+running|without\s+running)\b|(?:اجرا\s+نشد(?:ه)?|بررسی\s+نشد(?:ه)?|چک\s+نشد(?:ه)?|تست\s+نشد(?:ه)?|انجام\s+نشد(?:ه)?|اجرا\s+نکرد(?:م|یم)?)/i;

const FALSE_VERIFICATION_CLAIM_RE =
  /\b(?:(?:all|full|entire|every)\s+(?:tests?|checks?|specs?|test\s+suite|suite)\b[^.!?;:,\n—–]*\b(?:pass(?:ed|ing|es)?|succeeded|green)|(?:the\s+)?(?:tests?|checks?|specs?|test\s+suite|suite)\s+(?:all\s+)?(?:(?:are|is|were|was|have|has)\s+(?:[a-z]+\s+){0,2})?(?:pass(?:ed|ing|es)?|succeeded|green|exited?\s+0)|(?:0|zero)\s+(?:fail(?:ed|ing|ures?)|errors?)|verified\s+(?:with|by|that)\b|exit(?:ed)?\s+(?:code\s+)?0)\b/i;

const FULL_SUITE_CLAIM_RE =
  /\b(?:all\s+(?:tests?|checks?|specs?)\s+(?:(?:are|is|were|was|have|has)\s+(?:[a-z]+\s+){0,2})?(?:pass(?:ed|ing|es)?|succeeded|green)|(?:entire|full)\s+(?:test\s+)?suite\s+(?:(?:are|is|were|was|have|has)\s+(?:[a-z]+\s+){0,2})?(?:pass(?:ed|ing|es)?|succeeded|green))\b/i;

const ZERO_ACTION_COUNT_CLAIM_RE =
  /(?:(?<![/\d.#-])\d+\s*\/\s*\d+(?![/\d.])|\b\d+(?:\.\d+)?\s*%|\b\d+\s+(?:of|out\s+of)\s+\d+\b|\b\d+\s+(?:tests?|specs?|checks?|assertions?|suites?)\s+(?:passed|passing|succeeded|green|ran)\b|\b(?:passed|ran)\s+\d+\s+(?:tests?|specs?|checks?|assertions?|suites?)\b)/i;

const ZERO_ACTION_TEST_CONTEXT_RE =
  /\b(?:tests?|checks?|specs?|assertions?|suite|passed|passing|succeeded|green|vitest|jest|pytest|tsc|eslint)\b|[✅✓✔]|(?:تست|آزمون|پاس\s*شد|موفق)/i;

const CATEGORY_MENTION_PATTERNS: readonly {
  readonly category: CodingCheckCategory;
  readonly pattern: RegExp;
}[] = [
  {
    category: 'tests',
    pattern:
      /\b(?:tests?|test\s+suite|suite|specs?|vitest|jest|pytest|mocha|unittest|dotnet\s+test|node\s+--test)\b|(?:تست(?: ?ها)?|آزمون(?: ?ها)?|سوییت)/i,
  },
  {
    category: 'typecheck',
    pattern:
      /\b(?:type[\s-]?check(?:ing|er)?|tsc|check[\s-]?types|mypy|pyright|cargo\s+check|static\s+analysis|(?:zero|0|no)\s+type\s+errors?)\b|(?:تایپ ?چک)/i,
  },
  {
    category: 'lint',
    pattern:
      /\b(?:lint(?:er|ing)?|eslint|ruff|flake8|biome|oxlint|clippy|prettier(?!\s+(?:code|ui|layout|design|output)\b)|formatting|go\s+vet|format:check|check:format)\b|(?:لینت)/i,
  },
  {
    category: 'build',
    pattern:
      /\b(?:build(?:ing)?(?!\s+(?:a|an|our|its|this|these|that|those|up|out|script|config|file|dir|directory|folder|helper|tool)\b)|built(?!\s+(?:a|an|in|into|on|from|up|out)\b)|compil(?:ation|ing)|compiled(?!\s+(?:regex|regexp|pattern|template|query|schema|expression|function|shader|matcher)\b)|bundle[ds]?)\b|(?:بیلد)/i,
  },
];

function stripFencedAndQuotedSpans(text: string, stripInlineBackticks: boolean): string {
  let out = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/"[^"\n]*"/g, ' ')
    .replace(/«[^»\n]*»/g, ' ')
    .replace(/(^|[\s([{:;,—–-])'[^'\n]+'(?=$|[\s)\]}:;,.!?—–-])/g, '$1 ');
  if (stripInlineBackticks) {
    out = out.replace(/`[^`\n]*`/g, ' ');
  }
  return out;
}

function normalizeUnicodeDigits(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x06f0 && code <= 0x06f9) {
      out += String(code - 0x06f0);
    } else if (code >= 0x0660 && code <= 0x0669) {
      out += String(code - 0x0660);
    } else {
      out += text[i]!;
    }
  }
  return out;
}

function splitIntoClauses(text: string): string[] {
  return text
    .split(
      /(?:[.!?:](?=\s|$)|[;,\n—–]+|\b(?:but|however|although|though|while|yet)\b|\band\s+(?=(?:all|the|no|zero|0|everything|tests?|checks?|specs?|test\s+suite|suite|full|entire|updated|patched|modified|edited|wrote|fixed)\b))/i,
    )
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function hasPositiveClaimMatch(text: string, pattern: RegExp): boolean {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  for (const clause of splitIntoClauses(text)) {
    const re = new RegExp(pattern.source, flags);
    let match: RegExpExecArray | null;
    while ((match = re.exec(clause)) !== null) {
      const prefix = clause.slice(0, match.index);
      const directlyNegatedByNo = /(?:^|\s)no\s+$/i.test(prefix);
      if (!CLAUSE_NEGATION_RE.test(prefix) && !directlyNegatedByNo) {
        return true;
      }
    }
  }
  return false;
}

export function claimsPassedVerification(text: string): boolean {
  return hasPositiveClaimMatch(text, FALSE_VERIFICATION_CLAIM_RE);
}

export function claimsFullSuiteVerification(text: string): boolean {
  return hasPositiveClaimMatch(text, FULL_SUITE_CLAIM_RE);
}

const CODE_FENCE_LANG_RE =
  /^```(?:js|javascript|ts|typescript|tsx|jsx|mjs|cjs|py|python|rs|rust|go|css|scss|sql)\b[\s\S]*?```$/i;

function stripCodeOnlyFencedBlocks(text: string): string {
  // Preserve bare/text/json/yaml/toml/log/shell fenced blocks on zero-action checks so status
  // checklists or fake summaries cannot bypass detection, while ignoring code snippets.
  return text.replace(/```[^\n]*\n[\s\S]*?```/g, (block) =>
    CODE_FENCE_LANG_RE.test(block) ? ' ' : block.replace(/```[^\n]*\n?|```/g, ' '),
  );
}

const NON_EXEC_PREFIX_ONLY_RE =
  /^(?:did|do|does|didn['’]?t|haven['’]?t|hasn['’]?t|have\s+not|has\s+not)\s+(?:not\s+)?(?:run|execute|check|test|verify)\s+/i;

const BARE_CATEGORY_LIST_RE =
  /^(?:the\s+)?(?:tests?|test\s+suite|suite|specs?|type[\s-]?check(?:ing)?|tsc|lint(?:er|ing)?|eslint|build|compilation|تست(?: ?ها)?|تایپ ?چک|لینت|بیلد)(?:\s*(?:,|،|and|or|و)\s*(?:the\s+)?(?:tests?|test\s+suite|suite|specs?|type[\s-]?check(?:ing)?|tsc|lint(?:er|ing)?|eslint|build|compilation|تست(?: ?ها)?|تایپ ?چک|لینت|بیلد))*$/i;

/**
 * Splits text into atomic check sub-clauses for zero-action pass-claim detection so an honest
 * non-execution clause ("without running typecheck") never masks a sibling fabricated claim.
 */
function splitAtomicCheckSubclauses(cleaned: string): string[] {
  const out: string[] = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    if (line.includes('|')) {
      const cells = line
        .split('|')
        .map((c) => c.trim())
        .filter((c) => c.length > 0 && !/^[-:]+$/.test(c));
      if (cells.length >= 2) {
        for (let i = 0; i < cells.length; i += 2) {
          out.push(cells[i + 1] !== undefined ? `${cells[i]!} ${cells[i + 1]!}` : cells[i]!);
        }
        continue;
      }
    }

    for (const sentence of line.split(/(?:(?<=\S)[.!?](?=\s|$)|[;—–]+)/)) {
      const trimmedSentence = sentence.trim();
      if (trimmedSentence.length === 0) continue;

      const prepared = trimmedSentence
        .replace(/\(([^()\n]*)\)/g, (full, inner: string) =>
          CLAUSE_NEGATION_RE.test(inner) || EXPLICIT_NON_EXECUTION_RE.test(inner)
            ? `\n${inner}\n`
            : full,
        )
        .replace(/\s+(?=(?:(?:without|because|since|so)\b|(?:چون|بدون|زیرا)(?=\s|$)))/gi, '\n')
        .replace(
          /\s+(?=and\s+(?:not|no|did\s+not|didn['’]?t|do\s+not|don['’]?t|does\s+not|doesn['’]?t|was\s+not|wasn['’]?t|were\s+not|weren['’]?t|have\s+not|haven['’]?t|has\s+not|hasn['’]?t)\b)/gi,
          '\n',
        )
        .replace(
          /((?:not|never|didn['’]?t|wasn['’]?t|weren['’]?t|haven['’]?t|hasn['’]?t)\s+(?:been\s+)?(?:run|executed|checked|tested|verified|invoked|performed)|unrun|unverified|(?:اجرا|بررسی|چک|تست|انجام)\s+نشد(?:ه)?)\s*(?:[:]|[,،]?\s+(?:and|و)\s+)/gi,
          '$1\n',
        )
        .replace(/\s+(?:and|و)\s+/gi, (match, offset: number, full: string) => {
          const left = full.slice(0, offset).trim();
          const right = full.slice(offset + match.length).trim();
          if (BARE_CATEGORY_LIST_RE.test(left)) return match;
          if (NON_EXEC_PREFIX_ONLY_RE.test(left) && BARE_CATEGORY_LIST_RE.test(right)) return match;
          if (EXPLICIT_NON_EXECUTION_RE.test(left) || EXPLICIT_NON_EXECUTION_RE.test(right)) {
            return '\n';
          }
          return match;
        });

      for (const part of prepared.split(
        /(?:[,،\n]+|\b(?:but|however|although|though|while|yet)\b|(?:ولی|اما))/i,
      )) {
        const trimmed = part.trim();
        if (trimmed.length > 0) out.push(trimmed);
      }
    }
  }
  return out;
}

const ZERO_ACTION_STATUS_CLAIM_RE =
  /\b(?:pass(?:ed|ing|es)?|succeeded|clean(?:ly)?|green|ok|0\s+(?:fail(?:ed|ing|ures?)|errors?|warnings?)|zero\s+(?:fail(?:ed|ing|ures?)|errors?|warnings?)|no\s+(?:lint|type|build|test)\s+errors?|exited?\s+0|ran\s+(?:node\s+--test|npm\s+test|pnpm\s+(?:test|lint|typecheck|build)|vitest|jest|pytest|tsc|eslint|the\s+tests?)|linted|type[\s-]?checked|retested)\b|\[x\]|[✅✓✔]|(?:پاس\s*شد|با\s*موفقیت|موفق\s*بود|بدون\s*خطا|اوکی\s*(?:هست|است|بود))/i;

export function hasUnquotedZeroActionPassClaim(text: string): boolean {
  // Unwrap structured `joy_final` (bare or fenced) so JSON double quotes never mask claims.
  const structured = extractStructuredFinalExplanation(text);
  const candidate = structured !== undefined ? structured : text;

  const inspectable = normalizeUnicodeDigits(
    stripCodeOnlyFencedBlocks(candidate).replace(/\u200c/g, ' '),
  );
  const unquoted = stripFencedAndQuotedSpans(candidate, true);
  if (hasPositiveClaimMatch(unquoted, FALSE_VERIFICATION_CLAIM_RE)) return true;
  if (hasPositiveClaimMatch(unquoted, FULL_SUITE_CLAIM_RE)) return true;

  for (const segment of splitAtomicCheckSubclauses(inspectable)) {
    if (EXPLICIT_NON_EXECUTION_RE.test(segment)) continue;
    const proseSegment = segment.replace(/`([^`\n]+)`/g, '$1');
    if (
      !CLAUSE_NEGATION_RE.test(proseSegment) &&
      ZERO_ACTION_TEST_CONTEXT_RE.test(proseSegment) &&
      ZERO_ACTION_COUNT_CLAIM_RE.test(proseSegment)
    ) {
      return true;
    }
    const mentionsCategory = CATEGORY_MENTION_PATTERNS.some((item) =>
      item.pattern.test(proseSegment),
    );
    if (mentionsCategory && ZERO_ACTION_STATUS_CLAIM_RE.test(proseSegment)) {
      if (
        !CLAUSE_NEGATION_RE.test(proseSegment) ||
        /\bno\s+(?:lint|type|build|test)\s+errors?\b/i.test(proseSegment)
      ) {
        return true;
      }
    }
    if (
      /\bran\s+(?:node\s+--test|npm\s+(?:run\s+)?(?:test|lint|typecheck|build)|pnpm\s+(?:run\s+)?(?:test|lint|typecheck|build)|vitest|jest|pytest|tsc|eslint|the\s+tests?)\b/i.test(
        proseSegment,
      ) &&
      !CLAUSE_NEGATION_RE.test(proseSegment)
    ) {
      return true;
    }
  }
  return false;
}

export interface StructuredFinalEnvelope {
  readonly explanation: string;
  readonly checkIds?: readonly string[] | undefined;
}

/**
 * Optional structured separation helper: if a model emits `{"joy_final":{"explanation":"...","checkIds":["chk_1"]}}`
 * (either bare JSON or wrapped in a ```json ... ``` fence), extracts ONLY `explanation` and optional
 * `checkIds` and discards every other model-supplied field (never trusting status/passed/counts).
 */
export function extractStructuredFinalEnvelope(
  rawText: string,
): StructuredFinalEnvelope | undefined {
  let trimmed = rawText.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  if (fenced !== null) {
    trimmed = fenced[1]!.trim();
  }
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    const joyFinal = rec['joy_final'];
    if (typeof joyFinal !== 'object' || joyFinal === null || Array.isArray(joyFinal)) {
      return undefined;
    }
    const jf = joyFinal as Record<string, unknown>;
    const explanation = typeof jf['explanation'] === 'string' ? jf['explanation'].trim() : '';
    const rawIds = jf['checkIds'] ?? jf['evidenceIds'];
    const checkIds = Array.isArray(rawIds)
      ? rawIds
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v) => v.trim())
      : undefined;
    return {
      explanation,
      ...(checkIds !== undefined && checkIds.length > 0 ? { checkIds } : {}),
    };
  } catch {
    return undefined;
  }
}

export function extractStructuredFinalExplanation(rawText: string): string | undefined {
  return extractStructuredFinalEnvelope(rawText)?.explanation;
}

export function sanitizeInlineSummaryField(value: string): string {
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      if (!prevSpace && out.length > 0) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      out += value[i]!;
      prevSpace = false;
    }
  }
  return out.trim();
}

export function formatParsedCountsInline(counts: CodingParsedTestCounts | undefined): string {
  if (!counts) return '';
  if (counts.skipped !== undefined && counts.skipped > 0) {
    const passed = counts.passed ?? 0;
    const failed = counts.failed ?? 0;
    return `, ${passed} passed, ${counts.skipped} skipped, ${failed} failed`;
  }
  if (counts.passed !== undefined && counts.total !== undefined && counts.total > 0) {
    return `, ${counts.passed}/${counts.total} passed`;
  }
  if (counts.passed !== undefined && counts.passed > 0) {
    return `, ${counts.passed} passed`;
  }
  return '';
}

function formatBoundedCountedList(opts: {
  readonly countOnlyLabel: string;
  readonly listPrefix: string;
  readonly items: readonly string[];
  readonly separator: string;
  readonly suffix?: string;
  readonly maxChars: number;
}): string {
  const suffix = opts.suffix ?? '.';
  if (opts.items.length === 0) return `${opts.countOnlyLabel}${suffix}`;
  if (opts.items.length === 1) {
    const single = `${opts.listPrefix}${opts.items[0]}${suffix}`;
    return single.length <= opts.maxChars ? single : `${opts.countOnlyLabel}${suffix}`;
  }
  for (let k = opts.items.length; k >= 1; k -= 1) {
    const remaining = opts.items.length - k;
    const more = remaining > 0 ? ` (+${remaining} more)` : '';
    const candidate = `${opts.listPrefix}${opts.items.slice(0, k).join(opts.separator)}${more}${suffix}`;
    if (candidate.length <= opts.maxChars) {
      return candidate;
    }
  }
  return `${opts.countOnlyLabel}${suffix}`;
}

function formatBoundedCheckDescriptor(
  check: CodingVerificationCheckRecord,
  maxChars: number,
): string {
  const cmd = sanitizeInlineSummaryField(check.command) || 'check';
  let cwd = sanitizeInlineSummaryField(check.cwd) || '.';
  const scopePrefix = ` (${check.scope}, cwd=`;
  const exitSuffix = `, exited ${check.exitCode ?? 'null'})`;
  const maxCwdLen = maxChars - scopePrefix.length - exitSuffix.length - 14;
  if (cwd.length > maxCwdLen) {
    if (maxCwdLen >= 5) {
      cwd = `${cwd.slice(0, maxCwdLen - 3)}...`;
    } else {
      const compactMeta = ` (${check.scope}, exited ${check.exitCode ?? 'null'})`;
      const compactFull = `\`${cmd}\`${compactMeta}`;
      if (compactFull.length <= maxChars) return compactFull;
      const cmdBudget = Math.max(4, maxChars - compactMeta.length - 5);
      return `\`${cmd.slice(0, cmdBudget)}...\`${compactMeta}`.slice(0, maxChars);
    }
  }
  const meta = `${scopePrefix}${cwd}${exitSuffix}`;
  const full = `\`${cmd}\`${meta}`;
  if (full.length <= maxChars) return full;
  const cmdBudget = maxChars - meta.length - 5;
  if (cmdBudget >= 4) {
    return `\`${cmd.slice(0, cmdBudget)}...\`${meta}`;
  }
  return meta.trim().slice(0, maxChars);
}

function formatBoundedPassDescriptor(
  check: CodingVerificationCheckRecord,
  maxChars: number,
  options?: {
    readonly leadOverride?: string | undefined;
    readonly noteSuffix?: string | undefined;
  },
): string | undefined {
  const cmd = sanitizeInlineSummaryField(check.command) || 'check';
  const lead =
    options?.leadOverride ?? `${check.scope === 'full' ? 'Full' : 'Targeted'} check passed: `;
  const countPart = formatParsedCountsInline(check.parsedCounts);
  const cwdPart =
    check.cwd && check.cwd !== '.' ? `cwd=${sanitizeInlineSummaryField(check.cwd)}, ` : '';
  const notePart = options?.noteSuffix ? `; ${options.noteSuffix}` : '';
  const tailWithCounts = ` (${cwdPart}exit ${check.exitCode ?? 0}${countPart}${notePart}).`;
  const tailNoCounts = ` (${cwdPart}exit ${check.exitCode ?? 0}${notePart}).`;
  for (const tail of countPart ? [tailWithCounts, tailNoCounts] : [tailNoCounts]) {
    const full = `${lead}\`${cmd}\`${tail}`;
    if (full.length <= maxChars) return full;
    const cmdBudget = maxChars - lead.length - tail.length - 5;
    if (cmdBudget >= 8) {
      return `${lead}\`${cmd.slice(0, cmdBudget)}...\`${tail}`;
    }
  }
  return undefined;
}

function getCompletedCheckCategories(
  checks: readonly CodingVerificationCheckRecord[],
): readonly CodingCheckCategory[] {
  const seen = new Set<CodingCheckCategory>();
  for (const chk of checks) {
    if (isEffectivePassingCheck(chk)) {
      seen.add(chk.category ?? 'tests');
    }
  }
  return Array.from(seen);
}

function getMissingRequestedChecks(
  requestedChecks: readonly CodingCheckCategory[],
  completedChecks: readonly CodingCheckCategory[],
): readonly CodingCheckCategory[] {
  if (requestedChecks.length === 0) return [];
  const done = new Set(completedChecks);
  return requestedChecks.filter((cat) => !done.has(cat));
}

export function hasFullCheckForAllCategories(
  checks: readonly CodingVerificationCheckRecord[],
): boolean {
  const categories = getCompletedCheckCategories(checks);
  if (categories.length === 0) return false;
  return categories.every((cat) =>
    checks.some((chk) => (chk.category ?? 'tests') === cat && chk.scope === 'full'),
  );
}

function getAuthoritativeLatestChecksByCategory(
  checks: readonly CodingVerificationCheckRecord[],
): Map<CodingCheckCategory, CodingVerificationCheckRecord> {
  const latestFullByCategory = new Map<CodingCheckCategory, CodingVerificationCheckRecord>();
  const latestAnyByCategory = new Map<CodingCheckCategory, CodingVerificationCheckRecord>();
  for (const chk of checks) {
    if (!isEffectivePassingCheck(chk)) continue;
    const cat = chk.category ?? 'tests';
    latestAnyByCategory.set(cat, chk);
    if (chk.scope === 'full') {
      latestFullByCategory.set(cat, chk);
    }
  }
  const authoritative = new Map<CodingCheckCategory, CodingVerificationCheckRecord>();
  for (const [cat, anyChk] of latestAnyByCategory.entries()) {
    authoritative.set(cat, latestFullByCategory.get(cat) ?? anyChk);
  }
  return authoritative;
}

function getSkippedAuthoritativeCheck(
  checks: readonly CodingVerificationCheckRecord[],
): CodingVerificationCheckRecord | undefined {
  let found: CodingVerificationCheckRecord | undefined;
  for (const chk of getAuthoritativeLatestChecksByCategory(checks).values()) {
    if ((chk.parsedCounts?.skipped ?? 0) > 0) {
      found = chk;
    }
  }
  return found;
}

function getIncompleteCountAuthoritativeCheck(
  checks: readonly CodingVerificationCheckRecord[],
): CodingVerificationCheckRecord | undefined {
  let found: CodingVerificationCheckRecord | undefined;
  for (const chk of getAuthoritativeLatestChecksByCategory(checks).values()) {
    const c = chk.parsedCounts;
    if (c?.total !== undefined && c.passed !== undefined && c.passed < c.total) {
      found = chk;
    }
  }
  return found;
}

export function computeVerificationStatus(
  state: CodingExecutionStateSnapshot,
): CodingVerificationStatus {
  if (state.unresolvedFailures.length > 0 || state.failedMutations.length > 0) {
    return 'failed';
  }
  const committed = state.changedFiles.length > 0 && state.editRevision > 0;
  const relevantPassing = committed
    ? state.verificationChecks.filter(
        (chk) => chk.editRevision === state.editRevision && isEffectivePassingCheck(chk),
      )
    : state.verificationChecks.filter((chk) => isEffectivePassingCheck(chk));
  const completedChecks = getCompletedCheckCategories(relevantPassing);
  const missingChecks = getMissingRequestedChecks(state.requestedChecks, completedChecks);
  if (committed) {
    return relevantPassing.length > 0 && missingChecks.length === 0 ? 'verified' : 'unverified';
  }
  const overallZeroTests = state.verificationChecks.some((chk) => isZeroTestDiscoveryCheck(chk));
  if (overallZeroTests && relevantPassing.length === 0) {
    return 'unverified';
  }
  if (missingChecks.length > 0 && relevantPassing.length > 0) {
    return 'unverified';
  }
  return 'not-applicable';
}

export function buildFactualOutcomeSummary(
  state: CodingExecutionStateSnapshot,
  opts?: {
    readonly includeDiagnostic?: boolean;
    readonly extraNote?: string;
    readonly maxChars?: number;
  },
): string {
  const maxChars = opts?.maxChars ?? MAX_FACTUAL_SUMMARY_CHARS;
  const committed = state.changedFiles.map((f) => sanitizeInlineSummaryField(f));
  const failedMuts = state.failedMutations.map((m) => ({
    ...m,
    path: sanitizeInlineSummaryField(m.path),
    kind: sanitizeInlineSummaryField(m.kind),
    ...(m.code !== undefined ? { code: sanitizeInlineSummaryField(m.code) } : {}),
    summary: sanitizeInlineSummaryField(m.summary),
  }));
  const unresolved = state.unresolvedFailures;
  const postEvidence =
    state.editRevision > 0
      ? state.verificationChecks.filter(
          (chk) => chk.editRevision === state.editRevision && isEffectivePassingCheck(chk),
        )
      : [];
  const postZeroTests =
    state.editRevision > 0
      ? state.verificationChecks.filter(
          (chk) => chk.editRevision === state.editRevision && isZeroTestDiscoveryCheck(chk),
        )
      : [];
  const overallPassingChecks = state.verificationChecks.filter((chk) =>
    isEffectivePassingCheck(chk),
  );
  const overallZeroTests = state.verificationChecks.filter((chk) => isZeroTestDiscoveryCheck(chk));
  const extraNote = opts?.extraNote ? sanitizeInlineSummaryField(opts.extraNote) : undefined;

  const formatFailedMutationSegment = (
    leadPrefix: string,
    countOnlySingle: string,
    countOnlyPlural: string,
    budget: number,
  ): string => {
    const richItems = failedMuts.map((m) =>
      committed.length > 0
        ? `${m.path} (${m.kind} failed: ${m.code ?? m.summary}; not modified)`
        : `${m.path} (${m.kind} failed: ${m.code ?? m.summary})`,
    );
    const compactItems = failedMuts.map((m) => `${m.path} (${m.code ?? m.kind})`);
    const listPrefix =
      failedMuts.length === 1
        ? `${leadPrefix}failed `
        : `${leadPrefix}failed ${failedMuts.length} files: `;
    const countOnlyLabel = failedMuts.length === 1 ? countOnlySingle : countOnlyPlural;
    const rich = formatBoundedCountedList({
      countOnlyLabel,
      listPrefix,
      items: richItems,
      separator: '; ',
      maxChars: budget,
    });
    if (rich !== `${countOnlyLabel}.` || failedMuts.length === 0) {
      return rich;
    }
    return formatBoundedCountedList({
      countOnlyLabel,
      listPrefix,
      items: compactItems,
      separator: '; ',
      maxChars: budget,
    });
  };

  const minCommittedText =
    committed.length === 0
      ? '0 files modified.'
      : committed.length === 1
        ? 'Modified 1 file.'
        : `Modified ${committed.length} files.`;

  const formatCommittedSegment = (
    budget: number,
    verb: 'Modified' | 'Updated' = 'Modified',
  ): string | undefined => {
    if (committed.length === 0) {
      if ('No workspace files were modified.'.length <= budget) {
        return 'No workspace files were modified.';
      }
      return '0 files modified.'.length <= budget ? '0 files modified.' : undefined;
    }
    const minText =
      committed.length === 1 ? `${verb} 1 file.` : `${verb} ${committed.length} files.`;
    if (budget < minText.length) return undefined;
    if (committed.length === 1) {
      return formatBoundedCountedList({
        countOnlyLabel: `${verb} 1 file`,
        listPrefix: `${verb} `,
        items: committed,
        separator: ', ',
        maxChars: budget,
      });
    }
    return formatBoundedCountedList({
      countOnlyLabel: `${verb} ${committed.length} files`,
      listPrefix: `${verb} ${committed.length} files: `,
      items: committed,
      separator: ', ',
      maxChars: budget,
    });
  };

  const parts: string[] = [];
  let usedChars = 0;
  const pushSegment = (segment: string | undefined): void => {
    if (!segment || segment.length === 0) return;
    usedChars += (parts.length > 0 ? 1 : 0) + segment.length;
    parts.push(segment);
  };
  const remainingBudget = (reserveAfter = 0): number =>
    Math.max(0, maxChars - usedChars - (parts.length > 0 ? 1 : 0) - reserveAfter);

  const minCommittedReserve = minCommittedText.length + 1;
  const latestPass = postEvidence.at(-1);
  const relevantPassing = committed.length > 0 ? postEvidence : overallPassingChecks;
  const relevantZero = committed.length > 0 ? postZeroTests : overallZeroTests;
  const latestRelevantPass = relevantPassing.at(-1);
  const latestRelevantFull = relevantPassing.filter((chk) => chk.scope === 'full').at(-1);
  const latestRelevantTargeted = relevantPassing.filter((chk) => chk.scope === 'targeted').at(-1);
  const latestRelevantZero = relevantZero.at(-1);
  const hasRelevantFull = hasFullCheckForAllCategories(relevantPassing);
  const completedForSummary = getCompletedCheckCategories(relevantPassing);
  const missingForSummary = getMissingRequestedChecks(state.requestedChecks, completedForSummary);
  const skippedCheckInSummary = getSkippedAuthoritativeCheck(relevantPassing);
  const incompleteCheckInSummary = getIncompleteCountAuthoritativeCheck(relevantPassing);
  const missingChecksNote =
    missingForSummary.length > 0
      ? `requested checks did not run: ${missingForSummary.join(', ')}.`
      : undefined;

  const formatZeroTestsSegment = (chk: CodingVerificationCheckRecord, budget: number): string => {
    const cmd = sanitizeInlineSummaryField(chk.command) || 'check';
    const counts = chk.parsedCounts;
    const tail =
      counts !== undefined && (counts.skipped ?? 0) > 0 && (counts.passed ?? 0) === 0
        ? ` exited ${chk.exitCode ?? 0}, but 0 tests passed (${counts.skipped} skipped, ${counts.failed ?? 0} failed).`
        : counts !== undefined &&
            counts.total !== undefined &&
            counts.total > 0 &&
            (counts.passed ?? 0) === 0
          ? ` exited ${chk.exitCode ?? 0}, but 0/${counts.total} tests passed (0 passed, ${counts.failed ?? 0} failed).`
          : ` exited ${chk.exitCode ?? 0}, but no tests were found (0 tests run).`;
    const lead = 'Unverified: ';
    const full = `${lead}\`${cmd}\`${tail}`;
    if (full.length <= budget) return full;
    const cmdBudget = budget - lead.length - tail.length - 5;
    if (cmdBudget >= 4) {
      return `${lead}\`${cmd.slice(0, cmdBudget)}...\`${tail}`;
    }
    return 'Unverified: no tests were found (0 tests run).';
  };

  const minPassLen = latestPass !== undefined ? (latestPass.scope === 'full' ? 42 : 46) : 0;
  const passTextPreferred =
    latestPass !== undefined ? formatBoundedPassDescriptor(latestPass, 140) : undefined;
  const extraReserve = extraNote ? extraNote.length + 1 : 0;

  if (unresolved.length > 0) {
    const minFailedMutText =
      failedMuts.length === 1 ? 'Failed 1 file.' : `Failed ${failedMuts.length} files.`;
    const failedMutReserve = failedMuts.length > 0 ? minFailedMutText.length + 1 : 0;
    const rawPassReserve =
      passTextPreferred !== undefined ? Math.min(passTextPreferred.length, 100) + 1 : 0;
    const baseNonCheckReserves = failedMutReserve + extraReserve + minCommittedReserve;
    const passReserve =
      rawPassReserve > 0 && maxChars - (baseNonCheckReserves + rawPassReserve) >= 90
        ? rawPassReserve
        : 0;
    const failCheckBudget = Math.max(40, remainingBudget(baseNonCheckReserves + passReserve));
    if (unresolved.length === 1) {
      const desc = formatBoundedCheckDescriptor(unresolved[0]!, Math.max(24, failCheckBudget - 22));
      pushSegment(`Verification failed: ${desc}.`);
    } else {
      const lead = `Verification failed (${unresolved.length} checks): `;
      const descs = [...unresolved]
        .reverse()
        .map((c) =>
          formatBoundedCheckDescriptor(c, Math.max(24, failCheckBudget - lead.length - 16)),
        );
      const boundedChecks = formatBoundedCountedList({
        countOnlyLabel: `Verification failed (${unresolved.length} checks): ${descs[0]!}`,
        listPrefix: lead,
        items: descs,
        separator: '; ',
        maxChars: failCheckBudget,
      });
      pushSegment(boundedChecks);
    }

    if (failedMuts.length > 0) {
      const mutBudget = remainingBudget(passReserve + extraReserve + minCommittedReserve);
      if (mutBudget >= minFailedMutText.length) {
        pushSegment(
          formatFailedMutationSegment(
            '',
            'Failed 1 file',
            `Failed ${failedMuts.length} files`,
            mutBudget,
          ).replace(/^failed\b/, 'Failed'),
        );
      }
    }
    if (latestPass !== undefined) {
      const passBudget = remainingBudget(extraReserve + minCommittedReserve);
      if (passBudget >= minPassLen) {
        pushSegment(formatBoundedPassDescriptor(latestPass, passBudget));
      }
    }
    if (extraNote && remainingBudget(minCommittedReserve) >= extraNote.length) {
      pushSegment(extraNote);
    }
    pushSegment(formatCommittedSegment(remainingBudget(0)));
  } else if (failedMuts.length > 0) {
    if (committed.length > 0) {
      const rawPassReserve =
        passTextPreferred !== undefined ? Math.min(passTextPreferred.length, 100) + 1 : 0;
      const passReserve =
        rawPassReserve > 0 && maxChars - (extraReserve + minCommittedReserve + rawPassReserve) >= 60
          ? rawPassReserve
          : 0;
      const mutBudget = remainingBudget(passReserve + extraReserve + minCommittedReserve);
      pushSegment(
        formatFailedMutationSegment(
          'Partial edit: ',
          'Partial edit: failed 1 file',
          `Partial edit: failed ${failedMuts.length} files`,
          mutBudget,
        ),
      );
      if (latestPass !== undefined) {
        const passBudget = remainingBudget(extraReserve + minCommittedReserve);
        if (passBudget >= minPassLen) {
          pushSegment(formatBoundedPassDescriptor(latestPass, passBudget));
        }
      }
      if (extraNote && remainingBudget(minCommittedReserve) >= extraNote.length) {
        pushSegment(extraNote);
      }
      pushSegment(formatCommittedSegment(remainingBudget(0)));
    } else {
      const mutBudget = remainingBudget(extraReserve);
      pushSegment(
        formatFailedMutationSegment(
          'No workspace files were modified; ',
          'No workspace files were modified; failed 1 file',
          `No workspace files were modified; failed ${failedMuts.length} files`,
          mutBudget,
        ),
      );
      if (extraNote && remainingBudget(0) >= extraNote.length) {
        pushSegment(extraNote);
      }
    }
  } else {
    // Unified non-failure summary for BOTH edited-workspace and read-only turns.
    const hasFiles = committed.length > 0;
    const filesReserve = hasFiles
      ? (committed.length === 1 ? 'Updated 1 file.' : `Updated ${committed.length} files.`).length +
        1
      : 'No workspace files were modified.'.length + 1;
    const verb: 'Modified' | 'Updated' = hasFiles ? 'Updated' : 'Modified';
    const effectiveNote = extraNote ?? missingChecksNote;

    if (latestRelevantPass !== undefined) {
      if (effectiveNote) {
        pushSegment(`Unverified: ${effectiveNote}`);
        const passBudget = remainingBudget(filesReserve);
        if (passBudget >= 42) {
          pushSegment(formatBoundedPassDescriptor(latestRelevantPass, passBudget));
        }
      } else if (!hasRelevantFull) {
        const passBudget = remainingBudget(filesReserve);
        const targetedText = formatBoundedPassDescriptor(
          latestRelevantTargeted ?? latestRelevantPass,
          passBudget,
          {
            leadOverride: 'Targeted verification passed: ',
            noteSuffix: 'full suite not run',
          },
        );
        pushSegment(targetedText ?? 'Targeted verification passed (full suite not run).');
      } else if (skippedCheckInSummary !== undefined) {
        const passBudget = remainingBudget(filesReserve);
        const skippedText = formatBoundedPassDescriptor(skippedCheckInSummary, passBudget, {
          leadOverride: 'Verification passed with skips: ',
        });
        pushSegment(skippedText ?? 'Verification passed with skips.');
      } else {
        const passBudget = remainingBudget(filesReserve);
        const fullText = formatBoundedPassDescriptor(
          incompleteCheckInSummary ?? latestRelevantFull!,
          passBudget,
          {
            leadOverride: 'Verified (full): ',
          },
        );
        pushSegment(fullText ?? 'Verified (full).');
      }
      pushSegment(formatCommittedSegment(remainingBudget(0), verb));
    } else if (latestRelevantZero !== undefined) {
      pushSegment(formatZeroTestsSegment(latestRelevantZero, remainingBudget(filesReserve)));
      if (hasFiles && extraNote && remainingBudget(filesReserve) >= extraNote.length) {
        pushSegment(extraNote);
      }
      pushSegment(formatCommittedSegment(remainingBudget(0), verb));
    } else if (hasFiles) {
      pushSegment('Unverified: no verification check ran after the last edit.');
      if (extraNote && remainingBudget(filesReserve) >= extraNote.length) {
        pushSegment(extraNote);
      }
      pushSegment(formatCommittedSegment(remainingBudget(0), 'Updated'));
    } else if (extraNote) {
      const lowerNote =
        extraNote.length > 0 ? extraNote[0]!.toLowerCase() + extraNote.slice(1) : extraNote;
      pushSegment(`Unverified: ${lowerNote}`);
      pushSegment(formatCommittedSegment(remainingBudget(0)));
    } else {
      pushSegment('No workspace files were modified.');
    }
  }

  let summaryLine = parts.join(' ');
  if (summaryLine.length > maxChars) {
    summaryLine =
      unresolved.length > 0
        ? `Verification failed: ${formatBoundedCheckDescriptor(unresolved.at(-1)!, Math.max(24, maxChars - 22))}.`
        : failedMuts.length > 0
          ? committed.length > 0
            ? `Partial edit: failed ${failedMuts.length} file${failedMuts.length === 1 ? '' : 's'}.`
            : `No workspace files were modified; failed ${failedMuts.length} file${failedMuts.length === 1 ? '' : 's'}.`
          : committed.length > 0
            ? `Unverified: Updated ${committed.length} file${committed.length === 1 ? '' : 's'}.`
            : 'No workspace files were modified.';
  }
  if (opts?.includeDiagnostic && unresolved.length > 0) {
    const diag = unresolved.at(-1)?.outputExcerpt;
    if (diag) return `${summaryLine}\n${diag}`;
  }
  return summaryLine;
}

export function buildExecutionReport(
  state: CodingExecutionStateSnapshot,
  opts?: {
    readonly extraNote?: string;
    readonly statusOverride?: CodingVerificationStatus;
  },
): CodingExecutionReport {
  const status = opts?.statusOverride ?? computeVerificationStatus(state);
  const committed = [...state.changedFiles];
  const failedMuts = [...state.failedMutations];
  const unresolved = [...state.unresolvedFailures];
  const postPassing =
    state.editRevision > 0
      ? state.verificationChecks.filter(
          (chk) => chk.editRevision === state.editRevision && isEffectivePassingCheck(chk),
        )
      : [];
  const overallPassing = state.verificationChecks.filter((c) => isEffectivePassingCheck(c));
  const relevantPassing = committed.length > 0 ? postPassing : overallPassing;
  const relevantZeroTests =
    committed.length > 0
      ? state.editRevision > 0
        ? state.verificationChecks.filter(
            (chk) => chk.editRevision === state.editRevision && isZeroTestDiscoveryCheck(chk),
          )
        : []
      : state.verificationChecks.filter((c) => isZeroTestDiscoveryCheck(c));
  const noTestsFound = relevantPassing.length === 0 && relevantZeroTests.length > 0;
  const completedChecks = getCompletedCheckCategories(relevantPassing);
  const missingRequestedChecks = getMissingRequestedChecks(state.requestedChecks, completedChecks);
  const skippedAuthoritativeCheck = getSkippedAuthoritativeCheck(relevantPassing);
  const incompleteAuthoritativeCheck = getIncompleteCountAuthoritativeCheck(relevantPassing);
  const hasSkippedTests = skippedAuthoritativeCheck !== undefined;
  const allCategoriesFull = hasFullCheckForAllCategories(relevantPassing);
  const latestFullPassing = allCategoriesFull
    ? relevantPassing.filter((c) => c.scope === 'full').at(-1)
    : undefined;
  const latestTargetedPassing = !allCategoriesFull
    ? relevantPassing.filter((c) => c.scope === 'targeted').at(-1)
    : undefined;
  const verificationScope: CodingVerificationScope =
    unresolved.length > 0 || failedMuts.length > 0 || relevantPassing.length === 0
      ? 'none'
      : allCategoriesFull
        ? 'full'
        : 'targeted';
  const latestPassingCheck =
    skippedAuthoritativeCheck ??
    incompleteAuthoritativeCheck ??
    latestFullPassing ??
    latestTargetedPassing ??
    relevantPassing.at(-1);
  const latestCountedCheck = relevantPassing.filter((c) => c.parsedCounts !== undefined).at(-1);
  const effectiveCounts =
    skippedAuthoritativeCheck?.parsedCounts ??
    incompleteAuthoritativeCheck?.parsedCounts ??
    latestPassingCheck?.parsedCounts ??
    latestCountedCheck?.parsedCounts ??
    (noTestsFound ? relevantZeroTests.at(-1)?.parsedCounts : undefined);
  const summary = buildFactualOutcomeSummary(state, {
    ...(opts?.extraNote !== undefined ? { extraNote: opts.extraNote } : {}),
  });
  return {
    status,
    verificationScope,
    verificationRequested: state.requestedChecks.length > 0,
    requestedChecks: state.requestedChecks,
    completedChecks,
    missingRequestedChecks,
    ...(noTestsFound ? { noTestsFound: true } : {}),
    ...(hasSkippedTests ? { hasSkippedTests: true } : {}),
    modifiedFiles: committed,
    failedMutations: failedMuts,
    unresolvedFailures: unresolved,
    passingChecksSinceLastEdit: postPassing,
    passingChecksOverall: overallPassing,
    ...(latestPassingCheck !== undefined ? { latestPassingCheck } : {}),
    ...(effectiveCounts !== undefined ? { parsedCounts: effectiveCounts } : {}),
    summary,
  };
}

function renderValidatedCheckReferences(
  checkIds: readonly string[],
  report: CodingExecutionReport,
): string | undefined {
  const relevantChecks =
    report.modifiedFiles.length > 0
      ? report.passingChecksSinceLastEdit
      : report.passingChecksOverall;
  const byId = new Map<string, CodingVerificationCheckRecord>();
  for (const chk of relevantChecks) {
    if (chk.id) byId.set(chk.id, chk);
  }
  const matched: CodingVerificationCheckRecord[] = [];
  const seen = new Set<string>();
  for (const id of checkIds) {
    if (seen.has(id)) continue;
    const chk = byId.get(id);
    if (chk) {
      seen.add(id);
      matched.push(chk);
    }
  }
  if (matched.length === 0) return undefined;
  const descriptors = matched
    .map((chk) =>
      formatBoundedPassDescriptor(chk, 160, {
        leadOverride: chk.scope === 'full' ? 'Verified (full): ' : 'Targeted verification passed: ',
      }),
    )
    .filter((d): d is string => d !== undefined);
  if (descriptors.length === 0) return undefined;
  const fileNote =
    report.modifiedFiles.length === 0
      ? 'No workspace files were modified.'
      : report.modifiedFiles.length === 1
        ? `Updated ${sanitizeInlineSummaryField(report.modifiedFiles[0]!)}.`
        : `Updated ${report.modifiedFiles.length} files.`;
  const combined = `${descriptors.join(' ')} ${fileNote}`;
  return combined.length <= MAX_FACTUAL_SUMMARY_CHARS ? combined : report.summary;
}

const MAX_CHANGE_NOTE_CHARS = 240;

/**
 * Fail-closed filter for separating non-verification implementation notes from verification prose.
 * Any sentence touching verification, checks, commands, runners, statuses, counts/percentages, or
 * unmodified paths is unconditionally dropped — we never try to judge whether a model-authored
 * verification sentence is true or false because the host always renders the authoritative result.
 */
const VERIFICATION_PROSE_DOMAIN_RE =
  /\b(?:test(?:s|ed|ing)?|untested|retest(?:s|ed|ing)?|specs?|checks?|checked|checking|suites?|lint(?:s|ed|er|ing)?|eslint|prettier|ruff|biome|oxlint|clippy|format(?:ted|ting|ter)|type[\s-]?check(?:s|ed|er|ing)?|tsc|mypy|pyright|rebuild(?:s|ing)?|rebuilt|build(?:s|ing)?(?!\s+(?:a|an|our|its|this|these|that|those|up|out)\b)|built(?!\s+(?:a|an|in|into|on|from|up|out)\b)|compil(?:e|ing|ation)|compiled(?!\s+(?:regex|regexp|pattern|template|query|schema|expression|function|shader|matcher)\b)|bundle[ds]?|verif(?:y|ied|ying|ication)|assert(?:ion|ions)?|pass(?:ed|ing|es)?(?!\s+(?:\d+\s+)?(?:args?|arguments?|params?|parameters?|values?|props?|flags?|options?|items?|inputs?|data|context|through|down|along|into|to|in|over|back)\b)|fail(?:ed|ing|ures?)?|skipped|skipping|errors?|warnings?|regressions?|bugs?|problems?|crashed|timed\s+out|broken|exit(?:ed)?|status|score|percent|green|clean(?:ly)?(?!\s+(?:lookup|table|helper|function|api|interface|abstraction|separation|implementation|state|diff|layout)\b)|ran|run(?:ning)?|execut(?:e|ed|ing|ion)|reran|re-?run(?:ning)?|coverage|flaky|vitest|jest|pytest|mocha|unittest|node|npm|pnpm|yarn|bun|npx|cargo|dotnet|stdout|stderr|checkIds?|chk_\d+|succeeded|all\s+good|no\s+issues?|zero\s+issues?|0\s+issues?|works?|working|confirmed|unrun|unverified|done)\b|(?<!\b200\s+)\bok\b|\bresults?\s*:|[✅✓✔❌⚠]|\[[xX ]\]|%|\b\d+\s+(?:of|out\s+of)\s+\d+\b|(?:تست|آزمون|سوییت|لینت|تایپ[\s‌]?چک|بیلد|اجرا|پاس|موفق|ناموفق|شکست|خطا|بررسی|چک|نتیجه|نتایج|تایید|تأیید|کامپایل|سبز|اوکی|درصد|مشکل|سالم|رد\s*شد|باگ|ایراد|خراب)/i;

const BACKTICK_COMMAND_LIKE_RE = /`[^`\n]*(?:\s|--|&&|\|\||;|\|)[^`\n]*`/;
const PATH_LIKE_SEGMENT_RE =
  /(?:^|[\s([{:;,—–'"`])((?:\.{1,2}[\\/]|[A-Za-z0-9_.-]+[\\/])[A-Za-z0-9_./\\-]+)/g;
const CODE_FILENAME_RE =
  /\b([A-Za-z0-9_.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|rb|php|cs|cpp|cc|c|h|hpp|vue|svelte|sql|xml|txt|log|csv|ini|cfg|conf|env|lock|json|ya?ml|toml|md|css|scss|html|sh|ps1|bat|cmd)|Makefile|Dockerfile)\b/gi;
const RATIO_TOKEN_RE = /(?<![/\d.#-])(\d+)\s*\/\s*(\d+)(?![/\d]|\.\d)/g;
const ALLOWED_DESIGN_RATIOS: ReadonlySet<string> = new Set([
  '9/16',
  '16/9',
  '4/3',
  '3/4',
  '4/5',
  '5/4',
  '21/9',
  '9/21',
  '16/10',
  '10/16',
  '2/3',
  '3/2',
  '1/2',
  '1/3',
  '1/4',
]);

function extractSafeImplementationNote(rawText: string, modifiedFiles: readonly string[]): string {
  const withoutFences = rawText
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/```[\s\S]*$/g, '\n')
    .trim();
  if (withoutFences.length === 0) return '';

  const allowedPaths = new Set<string>();
  const allowedBasenames = new Set<string>();
  const allowedParentDirs = new Set<string>();
  for (const mod of modifiedFiles) {
    const norm = normalizeRelativeCwd(mod).toLowerCase();
    if (!norm || norm === '.') continue;
    allowedPaths.add(norm);
    const parts = norm.split('/');
    allowedBasenames.add(parts.at(-1)!);
    for (let i = 1; i < parts.length; i += 1) {
      allowedParentDirs.add(parts.slice(0, i).join('/'));
    }
  }

  const kept: string[] = [];
  for (const rawLine of withoutFences.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    // Reject Markdown tables, checklists, and bullet status lists unconditionally.
    if (line.includes('|') || /^[-*•]\s*\[[xX ]\]/.test(line)) continue;

    for (const rawSentence of line.split(/(?<=[.!?؟])\s+/)) {
      const sentence = rawSentence.trim();
      if (sentence.length === 0) continue;

      const norm = normalizeUnicodeDigits(sentence).replace(/\u200c/g, ' ');
      // Mask actually modified filenames (e.g. `build.js`, `eslint.config.mjs`) before checking
      // verification keywords so naming an edited file never drops an honest change explanation.
      let maskedForDomain = norm;
      for (const candidate of new Set([...allowedPaths, ...allowedBasenames])) {
        const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        maskedForDomain = maskedForDomain.replace(new RegExp(`\`?${escaped}\`?`, 'gi'), ' ');
      }
      if (
        VERIFICATION_PROSE_DOMAIN_RE.test(maskedForDomain) ||
        BACKTICK_COMMAND_LIKE_RE.test(norm)
      ) {
        continue;
      }

      // Drop any numeric ratio outside standard aspect/design ratios (e.g. `20/20.`, `50/50.`, `19/20`, `0/2.`).
      let hasDisallowedRatio = false;
      const ratioRe = new RegExp(RATIO_TOKEN_RE.source, 'g');
      let rm: RegExpExecArray | null;
      while ((rm = ratioRe.exec(norm)) !== null) {
        if (!ALLOWED_DESIGN_RATIOS.has(`${Number(rm[1])}/${Number(rm[2])}`)) {
          hasDisallowedRatio = true;
          break;
        }
      }
      if (hasDisallowedRatio) continue;

      // Drop any sentence referencing a directory/path (POSIX, Windows `\`, `./`, `../`) or file not in `modifiedFiles`.
      let hasUnmodifiedPath = false;
      const pathRe = new RegExp(PATH_LIKE_SEGMENT_RE.source, 'g');
      let pm: RegExpExecArray | null;
      while ((pm = pathRe.exec(norm)) !== null) {
        const candidate = pm[1]!.replace(/[.,;:!?)'"`]+$/, '');
        if (candidate.length === 0 || /^\d+(?:\/\d+)+$/.test(candidate)) continue;
        const low = normalizeRelativeCwd(candidate).toLowerCase();
        if (!allowedPaths.has(low) && !allowedParentDirs.has(low)) {
          hasUnmodifiedPath = true;
          break;
        }
      }
      if (hasUnmodifiedPath) continue;

      const fileRe = new RegExp(CODE_FILENAME_RE.source, 'gi');
      let fm: RegExpExecArray | null;
      while ((fm = fileRe.exec(norm)) !== null) {
        const low = fm[1]!.toLowerCase();
        if (!allowedBasenames.has(low) && !allowedPaths.has(low)) {
          hasUnmodifiedPath = true;
          break;
        }
      }
      if (hasUnmodifiedPath) continue;

      // Skip purely redundant boilerplate like "Updated x.js." (already stated in `report.summary`).
      const strippedBoilerplate = norm
        .replace(/^(?:updated|modified|edited|patched|changed)\s+/i, '')
        .replace(/[`'"]/g, '')
        .replace(/[.!?]+$/, '')
        .trim()
        .toLowerCase();
      if (allowedPaths.has(strippedBoilerplate) || allowedBasenames.has(strippedBoilerplate)) {
        continue;
      }

      kept.push(sentence);
    }
  }

  if (kept.length === 0) return '';
  let combined = '';
  for (const s of kept) {
    const next = combined.length === 0 ? s : `${combined} ${s}`;
    if (next.length > MAX_CHANGE_NOTE_CHARS) {
      if (combined.length === 0) {
        combined = `${s.slice(0, MAX_CHANGE_NOTE_CHARS - 3).trimEnd()}...`;
      }
      break;
    }
    combined = next;
  }
  return combined;
}

/**
 * Deterministic host-owned reply composer for verified turns (`verificationScope === 'full'`
 * with zero failures and zero missing requested checks).
 *
 * Architectural invariant:
 * - The factual verification result (`hostResult`, derived strictly from `report.summary` or
 *   locally rendered validated current `checkIds`) is ALWAYS present verbatim.
 * - Model prose has ZERO authority over commands, directories, counts, scope, or status.
 * - On skipped/incomplete/non-full/unresolved runs or read-only verification turns
 *   (`modifiedFiles.length === 0`), returns ONLY `hostResult`.
 * - On edited-workspace turns, optionally preserves clearly separated non-verification
 *   implementation notes (`extractSafeImplementationNote`) above `hostResult`.
 */
export function composeVerifiedFullReply(replyText: string, report: CodingExecutionReport): string {
  const hasIncompleteCounts =
    report.parsedCounts?.total !== undefined &&
    report.parsedCounts.passed !== undefined &&
    report.parsedCounts.passed < report.parsedCounts.total;

  const isCleanFullVerification =
    report.verificationScope === 'full' &&
    report.unresolvedFailures.length === 0 &&
    report.failedMutations.length === 0 &&
    report.missingRequestedChecks.length === 0 &&
    report.hasSkippedTests !== true &&
    !hasIncompleteCounts;

  const structured = extractStructuredFinalEnvelope(replyText);
  const hostResult =
    isCleanFullVerification && structured?.checkIds !== undefined
      ? (renderValidatedCheckReferences(structured.checkIds, report) ?? report.summary)
      : report.summary;

  if (!isCleanFullVerification || report.modifiedFiles.length === 0) {
    return hostResult;
  }

  const rawExplanation = structured !== undefined ? structured.explanation : replyText;
  const changeNote = extractSafeImplementationNote(rawExplanation, report.modifiedFiles);
  if (changeNote.length === 0) {
    return hostResult;
  }
  return `${changeNote}\n\n${hostResult}`;
}
