/*
 * MIT License
 *
 * Copyright (c) 2026 OpenFilm contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * Direct transplant from OpenFilm (https://github.com/openfilm/openfilm, commit da6c2f0, v0.5.7)
 * packages/openfilm/src/skill-file.mjs, adapted for JOY Media (product strings scrubbed per TRADEMARK.md).
 */

/**
 * A SKILL.md as written: its front matter read (parseSkillFile), and what it tells an agent checked by the rules every
 * agent's reading holds it to (skillFileProblems).
 *
 * An agent chooses a skill by its description alone: every agent is given each skill's name and description in a list
 * at the start of a conversation, and reads the SKILL.md only when it has chosen it. So:
 * - At most 1,024 characters: the Agent Skills standard's rule, which Claude's and Codex's reading holds to.
 * - Best at most 500: every skill on is listed whole, in every request.
 * - What it is for first, in a sentence of its own (Codex, which shortens a long list, keeps the start); then when to
 *   read it, in the cases a person asks for it; no list of the words people might ask with.
 * - In English: the agent reads it best and understands a request in any language without the request's words in it.
 * - Written so any YAML reader reads it: quoted when it holds `: ` (Pi's and Codex's refuse it plain), no tags.
 */

/** The longest description: the Agent Skills standard's, which Claude's and Codex's reading holds to. */
export const DESCRIPTION_MAX = 1024;
/** The longest description kept well: every agent carries it in every request. */
export const DESCRIPTION_KEPT = 500;

export interface ParsedSkillFile {
  readonly fields: Record<string, string>;
  readonly body: string;
}

export interface SkillFileAdvice {
  readonly rule: string;
  readonly line?: number | undefined;
  readonly quote: string;
}

export interface SkillFileProblems {
  readonly warnings: string[];
  readonly advice: SkillFileAdvice[];
}

/**
 * The front matter of a SKILL.md: its flat `key: value` lines, values plain, quoted, or a block (`|`, `>`) of the
 * lines indented under them. Enough for `name` and `description`; anything else is kept as text.
 */
export function parseSkillFile(text: string): ParsedSkillFile {
  const m = /^\uFEFF?---\r?\n((?:[\s\S]*?\r?\n)?)---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { fields: {}, body: text.trim() };
  const fields: Record<string, string> = {};
  const lines = (m[1] ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const kv = /^([A-Za-z][\w-]*):(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    const raw = kv[2];
    if (key === undefined || raw === undefined) continue;
    let value = raw.trim();
    if (/^[|>][+-]?$/.test(value)) {
      const block: string[] = [];
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (nextLine === undefined || (!/^\s/.test(nextLine) && nextLine !== '')) break;
        i += 1;
        block.push(nextLine);
      }
      const nonEmptyIndents = block
        .filter((l) => l.trim().length > 0)
        .map((l) => /^\s*/.exec(l)?.[0].length ?? 0);
      const indent = nonEmptyIndents.length > 0 ? Math.min(...nonEmptyIndents) : 0;
      const kept = block.map((l) => l.slice(Number.isFinite(indent) ? indent : 0));
      value = (
        value.startsWith('>') ? kept.join(' ').replace(/\s+/g, ' ') : kept.join('\n')
      ).trim();
    } else if (/^"(?:[^"\\]|\\.)*"$/.test(value)) {
      try {
        const parsed: unknown = JSON.parse(value);
        value = typeof parsed === 'string' ? parsed : value.slice(1, -1);
      } catch {
        value = value.slice(1, -1);
      }
    } else if (/^'.*'$/.test(value)) {
      value = value.slice(1, -1).replace(/''/g, "'");
    } else {
      /* a plain value may go on over the lines indented under it */
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (nextLine === undefined || !/^\s+\S/.test(nextLine)) break;
        i += 1;
        value += ` ${nextLine.trim()}`;
      }
    }
    fields[key] = value;
  }
  return { fields, body: text.slice(m[0].length).trim() };
}

/** A letter of another script than English's (Latin). */
const OTHER_SCRIPT = /[^\P{L}\p{Script=Latin}]/u;

/** `text` shortened for a quote. */
const quoted = (text: string): string => {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > 60 ? `${t.slice(0, 59)}…` : t;
};

/**
 * A plain (unquoted) front matter value a YAML reader refuses: `: ` or ` #` in it, or a character YAML reads as its
 * own first.
 */
const plainRefused = (value: string): boolean =>
  /:\s|:$|\s#/.test(value) || /^[[\]{}&*!%@`,#|>'"]/.test(value) || /^[-?:](\s|$)/.test(value);

/**
 * What a SKILL.md tells an agent, checked.
 *
 * `warnings`: what an agent would read wrong or not at all (a description past DESCRIPTION_MAX,
 * a front matter value a YAML reader refuses, a tag in the description).
 * `advice`: what makes it chosen less well, said and let be (a description past DESCRIPTION_KEPT,
 * words in another script than English), each with the line it is about.
 */
export function skillFileProblems(text: string): SkillFileProblems {
  const warnings: string[] = [];
  const advice: SkillFileAdvice[] = [];
  const head = /^\uFEFF?---\r?\n((?:[\s\S]*?\r?\n)?)---[ \t]*(?:\r?\n|$)/.exec(text);
  const lines = text.split(/\r?\n/);
  const headLines = head ? (head[1] ?? '').split(/\r?\n/) : [];

  /* each plain value with the lines it goes on over, as a YAML reader takes it */
  for (let i = 0; i < headLines.length; i += 1) {
    const headLine = headLines[i] ?? '';
    const kv = /^([A-Za-z][\w-]*):[ \t]*(.*)$/.exec(headLine);
    if (!kv) continue;
    const key = kv[1];
    const rawVal = kv[2];
    if (key === undefined || rawVal === undefined || !['name', 'description'].includes(key)) {
      continue;
    }
    const parts: string[] = [rawVal.trim()];
    const first = parts[0] ?? '';
    if (!first || /^[|>][+-]?$/.test(first) || /^["']/.test(first)) continue;
    while (i + 1 < headLines.length) {
      const nextLine = headLines[i + 1];
      if (nextLine === undefined || !/^\s+\S/.test(nextLine)) break;
      i += 1;
      parts.push(nextLine.trim());
    }
    if (parts.some(plainRefused)) {
      warnings.push(
        `its ${key} has \`: \`, \` #\` or a first character a YAML reader takes as its own, and is not quoted: Pi and Codex do not read it. Put it in double quotes`,
      );
    }
  }

  const description = (parseSkillFile(text).fields.description ?? '').replace(/\s+/g, ' ').trim();
  const at =
    1 +
    Math.max(
      0,
      headLines.findIndex((l) => l.startsWith('description:')),
    );
  if (description.length > DESCRIPTION_MAX) {
    warnings.push(
      `its description is ${description.length} characters: the Agent Skills standard, Claude's and Codex's take at most ${DESCRIPTION_MAX}`,
    );
  }
  if (/<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>/.test(description)) {
    warnings.push(
      "its description has a tag in it: an agent is given it inside tags of JOY Media's, so say it in words",
    );
  }
  if (description) {
    if (description.length > DESCRIPTION_KEPT) {
      advice.push({
        rule: 'description-long',
        line: at + 1,
        quote: `its description is ${description.length} characters: every agent carries it in every request, so at most ${DESCRIPTION_KEPT}; what it is for, then when to read it, and no list of the words people might ask with`,
      });
    }
    const other = description.split(/[,;:()]\s*|\s+/).find((w) => OTHER_SCRIPT.test(w));
    if (other) {
      advice.push({
        rule: 'not-english',
        line: at + 1,
        quote: `its description has words in another script than English ("${quoted(other)}"): an agent reads English best and understands a request in any language; what people see in theirs goes in plugin.json (title, summary)`,
      });
    }
  }

  /* the body: prose in another script, outside code */
  const start = head ? head[0].split(/\r?\n/).length - 1 : 0;
  let fenced = false;
  const others: number[] = [];
  for (let n = start; n < lines.length; n += 1) {
    const current = lines[n] ?? '';
    if (/^\s*(```|~~~)/.test(current)) {
      fenced = !fenced;
      continue;
    }
    if (!fenced && OTHER_SCRIPT.test(current.replace(/`[^`]*`/g, ''))) {
      others.push(n);
    }
  }
  if (others.length > 0) {
    const n = others[0]!;
    const offendingLine = lines[n] ?? '';
    advice.push({
      rule: 'not-english',
      line: n + 1,
      quote: `${others.length === 1 ? 'a line is' : `${others.length} lines are`} in another script than English ("${quoted(offendingLine)}"): write what an agent reads in English, a person's words only as examples in code`,
    });
  }

  return { warnings, advice };
}
