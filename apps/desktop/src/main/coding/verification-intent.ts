/**
 * Shared prompt-intent classifier for workspace verification requests.
 *
 * Separates explicit verification execution requests (English, Persian, and mixed-language
 * prompts containing literal commands such as ``Run `tsc --noEmit` and `eslint .` please.``
 * or `` `node --test` رو اجرا کن ``) from ordinary conversation, how-to questions, planning,
 * negations, and passive quoted mentions.
 */
import type { CodingCheckCategory } from './verification-evidence.js';

/**
 * Normalizes a user prompt for execution-intent classification: removes fenced blocks and
 * quoted mentions (which discuss commands passively), while unwrapping inline backticked
 * commands ONLY when paired with an English or Persian execution verb.
 *
 * Note: Backticked spans may contain literal dots (e.g. `` `eslint .` ``) so the English
 * execution span matches `(?:`[^`\n]+`|[^.!?;:\n])*` instead of terminating early at `.`.
 */
function normalizePromptForExecutionIntent(text: string): string {
  let s = text
    .replace(/\u200c/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/"[^"\n]*"/g, ' ')
    .replace(/«[^»\n]*»/g, ' ')
    .replace(/(^|[\s([{:;,—–-])'[^'\n]+'(?=$|[\s)\]}:;,.!?—–-])/g, '$1 ');

  // Unwrap inline code spans governed by an English execution verb (including dots inside backticks).
  s = s.replace(
    /(\b(?:run|execute|re-?run|verify|check|validate|test)\b(?:`[^`\n]+`|[^.!?;:\n])*)/gi,
    (segment) => segment.replace(/`([^`\n]+)`/g, '$1'),
  );

  // Unwrap one or more inline code spans followed by a Persian execution verb
  // (e.g. "`node --test` رو اجرا کن" or "`tsc --noEmit` و `eslint .` رو اجرا کن").
  s = s.replace(
    /((?:`[^`\n]+`(?:\s*(?:و|,|،)\s*)?)+)(\s*(?:را|رو)?\s*(?:اجرا|ران|چک|تایید|بررسی|تست)\s*کن)/g,
    (_m, cmds: string, action: string) => `${cmds.replace(/`([^`\n]+)`/g, '$1')}${action}`,
  );

  // Strip any remaining passive inline code spans (e.g. "The CI step `run tests` failed").
  return s.replace(/`[^`\n]*`/g, ' ');
}

/**
 * Sentence-level framing patterns (questions, conditionals, planning, explicit negations,
 * "explain how/what/why") that govern the ENTIRE sentence so trailing conjunctions such as
 * "Let's write a plan to check the build and run tests" are never treated as execution orders.
 */
const GOVERNING_NON_EXECUTION_RE =
  /\b(?:how\s+(?:do|can|should|would|to)|what\s+(?:is|are|does|do|command|would|should|mean)|why\s+(?:is|are|does|do|would)|where\s+(?:is|are|can)|should\s+i|can\s+i|could\s+i|if\s+i|before\s+we|when\s+we|(?:explain|describe)\s+(?:how|what|why|when|where|whether|if)\b|summarize\s+(?:what|how|the\s+output)|tell\s+me\s+(?:how|what|why)|show\s+(?:me\s+)?(?:an?\s+)?example|give\s+(?:me\s+)?(?:an?\s+)?example|quote|write\s+a\s+plan|plan\s+(?:how|to)|can\s+we\s+plan|let['’]?s\s+(?:write\s+a\s+)?plan|outline|suggest|recommend|help\s+me\s+understand|(?:do\s+not|don['’]?t|never|skip|without)\s+(?:run(?:ning)?|exec(?:ute|uting)?|test(?:ing)?|verify(?:ing)?|check(?:ing)?))\b|(?:چطور|چگونه|چرا|چیست|چه\s+دستوری|مثال|نمونه|برنامه\s*(?:ریزی|تست)|پیشنهاد|آیا\s+می\s*توانم|می\s*تونم|نمی\s*خواهم|نمی\s*خوام|اجرا\s+نکن|تست\s+نکن)/i;

const NON_EXECUTION_CLAUSE_RE =
  /\b(?:how\s+(?:do|can|should|would|to)|what\s+(?:is|are|does|do|command|would|should|mean)|why\s+(?:is|are|does|do|would)|where\s+(?:is|are|can)|should\s+i|can\s+i|could\s+i|if\s+i|before\s+we|when\s+we|explain|describe|summarize\s+(?:what|how|the\s+output)|tell\s+me\s+(?:how|what|why)|show\s+(?:me\s+)?(?:an?\s+)?example|give\s+(?:me\s+)?(?:an?\s+)?example|quote|write\s+a\s+plan|plan\s+(?:how|to)|can\s+we\s+plan|let['’]?s\s+(?:write\s+a\s+)?plan|outline|suggest|recommend|help\s+me\s+understand|(?:do\s+not|don['’]?t|never|skip|without)\s+(?:run(?:ning)?|exec(?:ute|uting)?|test(?:ing)?|verify(?:ing)?|check(?:ing)?))\b|(?:چطور|چگونه|چرا|چیست|چه\s+دستوری|توضیح|شرح\s+بده|مثال|نمونه|برنامه\s*(?:ریزی|تست)|پیشنهاد|آیا\s+می\s*توانم|می\s*تونم|نمی\s*خواهم|نمی\s*خوام|اجرا\s+نکن|تست\s+نکن)/i;

const EN_VERIFICATION_EXECUTION_RE =
  /\b(?:(?:run|execute|re-?run|verify|check|validate|test)\s+(?:the\s+|all\s+|our\s+|my\s+|this\s+|these\s+)?(?:[a-z0-9_./-]+\s+){0,3}?(?:workspace|repo(?:sitory)?|codebase|project|tests?|test\s+suite|suite|specs?|checks?|type[\s-]?check(?:ing)?|check[\s-]?types|tsc|mypy|pyright|eslint|ruff|flake8|biome|oxlint|prettier|lint(?:er|ing)?|build|vitest|jest|pytest|mocha|node\s+--test|npm\s+test|pnpm\s+test|cargo\s+test|go\s+test)|(?:run|execute|re-?run)\s+(?:pnpm|npm|yarn|bun|npx|node|cargo|go)\s+(?:[^\n;,.!?]+\s+)?(?:--test|test|vitest|jest|pytest|tsc|mypy|pyright|eslint|ruff|prettier|lint|type[\s-]?check|check|build)|check\s+(?:if|whether)\s+(?:the\s+|all\s+)?(?:[a-z0-9_./-]+\s+){0,2}?(?:tests?|checks?|suite|build|type[\s-]?check|lint)\s+pass(?:es|ing)?|make\s+sure\s+(?:the\s+|all\s+)?(?:tests?|checks?|suite|build|type[\s-]?check|lint)\s+pass(?:es)?|verify\s+(?:that\s+)?(?:the\s+|all\s+|my\s+|these\s+)?(?:tests?|checks?|suite|changes|it|everything)(?:\s+(?:pass(?:es)?|works?|builds?))?|(?:did|do|are)\s+(?:the\s+|all\s+)?(?:tests?|checks?|suite)\s+pass(?:ing|ed)?)\b/i;

const FA_VERIFICATION_TARGET_RE =
  /(?:تست(?: ?ها)?|آزمون(?: ?ها)?|تایپ ?چک|ورک ?اسپیس|پروژه|سوییت|بیلد|لینت)/;
const FA_VERIFICATION_ACTION_RE =
  /(?:اجرا\s*کن(?:ید|ی)?(?![م])|ران\s*کن(?:ید|ی)?(?![م])|چک\s*کن(?:ید|ی)?(?![م])|تایید\s*کن(?:ید|ی)?(?![م])|بررسی\s*کن(?:ید|ی)?(?![م])|تست\s*کن(?:ید|ی)?(?![م])|بگیر(?:ید)?(?![م])|پاس\s*میش|پاس\s*می\s*ش|آیا\s+تست)/;

const CATEGORY_MENTION_TESTS_RE =
  /\b(?:tests?|test\s+suite|suite|specs?|vitest|jest|pytest|mocha|node\s+--test|npm\s+test|pnpm\s+test|yarn\s+test|bun\s+test|cargo\s+test|go\s+test)\b|(?:تست(?: ?ها)?|آزمون(?: ?ها)?|سوییت)/i;
const CATEGORY_MENTION_TYPECHECK_RE =
  /\b(?:type[\s-]?check(?:ing)?|check[\s-]?types|tsc|mypy|pyright)\b|(?:تایپ ?چک)/i;
const CATEGORY_MENTION_LINT_RE =
  /\b(?:lint(?:er|ing)?|eslint|ruff|flake8|biome|oxlint|clippy|prettier\s+(?:--check|-c))\b|(?:لینت)/i;
const CATEGORY_MENTION_BUILD_RE = /\b(?:build|compile|bundle)\b|(?:بیلد)/i;

const NON_VERIFY_CLAUSE_START_RE =
  /^(?:update|edit|patch|modify|write|create|add|fix|refactor|remove|delete|rename|document|commit|push|open|read|show|print|summarize|explain)\b/i;
const FA_EDIT_CLAUSE_RE = /(?:آپدیت|ویرایش|اصلاح|تغییر|بساز|اضافه|حذف|بنویس|بخوان)/;

function hasAnyVerificationTarget(clause: string): boolean {
  return (
    FA_VERIFICATION_TARGET_RE.test(clause) ||
    CATEGORY_MENTION_TESTS_RE.test(clause) ||
    CATEGORY_MENTION_TYPECHECK_RE.test(clause) ||
    CATEGORY_MENTION_LINT_RE.test(clause) ||
    CATEGORY_MENTION_BUILD_RE.test(clause)
  );
}

/**
 * Splits a prompt into sentences without breaking standalone path-dot arguments like `eslint . and tsc`.
 */
function splitPromptSentences(text: string): string[] {
  return text
    .split(/[;\n]+|(?<=\S)\.(?=\s|$)|\?(?=\s|$)/)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
}

function collectCategoriesFromClause(clause: string, out: Set<CodingCheckCategory>): void {
  const beforeSize = out.size;
  if (CATEGORY_MENTION_TESTS_RE.test(clause)) out.add('tests');
  if (CATEGORY_MENTION_TYPECHECK_RE.test(clause)) out.add('typecheck');
  if (CATEGORY_MENTION_LINT_RE.test(clause)) out.add('lint');
  if (CATEGORY_MENTION_BUILD_RE.test(clause)) out.add('build');
  if (out.size === beforeSize) {
    out.add('tests');
  }
}

/**
 * Extracts explicit verification check categories requested by a user prompt (`tests`, `typecheck`,
 * `lint`, `build`) while rejecting how-to questions, advice, planning, negations, and passive
 * quoted mentions. Supports English, Persian, and mixed-language prompts with literal commands.
 */
export function extractRequestedCheckCategories(
  userPrompt: string,
  planOnly = false,
): readonly CodingCheckCategory[] {
  if (planOnly) return [];
  const normalized = normalizePromptForExecutionIntent(userPrompt).trim();
  if (normalized.length === 0) return [];
  const requested = new Set<CodingCheckCategory>();

  for (const sentence of splitPromptSentences(normalized)) {
    const subParts = sentence
      .split(
        /(?:[,،]?\s+(?:and|then|but)\s+|[,،]?\s+(?:و|ولی|اما)\s+|\s+(?=without\s+(?:run(?:ning)?|exec(?:ute|uting)?|test(?:ing)?|verify(?:ing)?|check(?:ing)?)\b)|[,،]\s+(?=(?:explain|describe|summarize|tell\s+me|do\s+not|don['’]?t|never|skip|without|run|execute|re-?run|verify|check|توضیح|اجرا|نمی)))/i,
      )
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (subParts.length === 0) continue;

    if (GOVERNING_NON_EXECUTION_RE.test(subParts[0]!)) {
      continue;
    }

    const actionableParts = subParts.filter((part) => !NON_EXECUTION_CLAUSE_RE.test(part));
    if (actionableParts.length === 0) continue;

    // Evaluate all English verification spans without leaking nouns from unrelated edit clauses.
    for (let i = 0; i < actionableParts.length; i += 1) {
      const part = actionableParts[i]!;
      const enMatch = EN_VERIFICATION_EXECUTION_RE.exec(part);
      if (enMatch !== null) {
        const spanParts = [part.slice(enMatch.index)];
        let nextIdx = i + 1;
        while (nextIdx < actionableParts.length) {
          const next = actionableParts[nextIdx]!;
          if (NON_VERIFY_CLAUSE_START_RE.test(next) && !EN_VERIFICATION_EXECUTION_RE.test(next)) {
            break;
          }
          if (EN_VERIFICATION_EXECUTION_RE.test(next)) {
            break;
          }
          spanParts.push(next);
          nextIdx += 1;
        }
        collectCategoriesFromClause(spanParts.join(' and '), requested);
        i = nextIdx - 1;
      }
    }

    // Evaluate Persian and mixed-language verification clauses (including literal English commands
    // like "`node --test` رو اجرا کن" or "`tsc --noEmit` و `eslint .` رو اجرا کن") while isolating
    // preceding edit clauses.
    for (let i = 0; i < actionableParts.length; i += 1) {
      const part = actionableParts[i]!;
      if (!FA_VERIFICATION_ACTION_RE.test(part)) continue;
      const faSpanParts = [part];
      for (let prevIdx = i - 1; prevIdx >= 0; prevIdx -= 1) {
        const prev = actionableParts[prevIdx]!;
        if (FA_EDIT_CLAUSE_RE.test(prev) || FA_VERIFICATION_ACTION_RE.test(prev)) {
          break;
        }
        if (hasAnyVerificationTarget(prev)) {
          faSpanParts.unshift(prev);
        } else {
          break;
        }
      }
      const faSpan = faSpanParts.join(' و ');
      if (hasAnyVerificationTarget(faSpan)) {
        collectCategoriesFromClause(faSpan, requested);
      }
    }
  }

  return Array.from(requested);
}

export function isAdvisoryOrExamplePrompt(userPrompt: string, planOnly = false): boolean {
  if (planOnly) return true;
  if (extractRequestedCheckCategories(userPrompt, planOnly).length > 0) return false;
  const normalized = normalizePromptForExecutionIntent(userPrompt).trim();
  if (normalized.length === 0) return true;
  const clauses = splitPromptSentences(normalized);
  return clauses.length > 0 && clauses.every((clause) => NON_EXECUTION_CLAUSE_RE.test(clause));
}

/**
 * Distinguishes explicit workspace verification/test execution requests (English, Persian, and
 * mixed-language) from ordinary conversation, how-to questions, advice, quoted examples, and planning.
 */
export function isVerificationExecutionRequest(userPrompt: string, planOnly = false): boolean {
  return extractRequestedCheckCategories(userPrompt, planOnly).length > 0;
}
