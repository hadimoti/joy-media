import type { ReactNode } from 'react';

/**
 * A small inline formatter for Joy Code assistant text. It turns `**bold**`,
 * `*italic*`, `_italic_` and `` `code` `` into React nodes. Nothing is parsed as
 * HTML: text becomes React text, so `<script>` stays plain. Links and images
 * are not recognised and stay as written. A mark that is not closed on the same
 * line stays plain text.
 */

export type JoyCodeInlineNode =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'strong'; readonly children: readonly JoyCodeInlineNode[] }
  | { readonly kind: 'em'; readonly children: readonly JoyCodeInlineNode[] };

interface InlineContext {
  readonly inStrong: boolean;
  readonly inEm: boolean;
}

interface Rule {
  readonly kind: 'code' | 'strong' | 'em';
  readonly pattern: RegExp;
  readonly allowed: boolean;
}

interface Found {
  readonly index: number;
  readonly end: number;
  readonly node: JoyCodeInlineNode;
}

function rulesFor(context: InlineContext): readonly Rule[] {
  return [
    // Code is literal: marks inside it are not parsed.
    { kind: 'code', pattern: /`([^`\n]+)`/g, allowed: true },
    // Bold cannot contain another `**`, so an unbalanced pair stays plain.
    {
      kind: 'strong',
      pattern: /\*\*(?=\S)((?:(?!\*\*)[^\n])*?\S)\*\*/g,
      allowed: !context.inStrong,
    },
    // A single `*` must hug its text, so `2 * 3 * 4` stays plain.
    {
      kind: 'em',
      pattern: /(?<!\*)\*(?![\s*])((?:\*\*[^\n]*?\*\*|[^*\n])+?)(?<![\s*])\*(?!\*)/g,
      allowed: !context.inEm,
    },
    // An underscore inside a word (snake_case_name) is not an italic mark.
    {
      kind: 'em',
      pattern: /(?<![\p{L}\p{N}_])_(?![\s_])([^_\n]+?)(?<![\s_])_(?![\p{L}\p{N}_])/gu,
      allowed: !context.inEm,
    },
  ];
}

function nextMatch(text: string, from: number, context: InlineContext): Found | undefined {
  let best: Found | undefined;
  for (const rule of rulesFor(context)) {
    if (!rule.allowed) continue;
    rule.pattern.lastIndex = from;
    const match = rule.pattern.exec(text);
    if (match === null) continue;
    if (best !== undefined && best.index <= match.index) continue;
    const end = match.index + match[0].length;
    const content = match[1] ?? '';
    if (rule.kind === 'code') {
      best = { index: match.index, end, node: { kind: 'code', text: content } };
    } else if (rule.kind === 'strong') {
      best = {
        index: match.index,
        end,
        node: {
          kind: 'strong',
          children: parseInline(content, { inStrong: true, inEm: context.inEm }),
        },
      };
    } else {
      best = {
        index: match.index,
        end,
        node: {
          kind: 'em',
          children: parseInline(content, { inStrong: context.inStrong, inEm: true }),
        },
      };
    }
  }
  return best;
}

function parseInline(text: string, context: InlineContext): JoyCodeInlineNode[] {
  const nodes: JoyCodeInlineNode[] = [];
  const pushText = (value: string): void => {
    if (value.length === 0) return;
    const last = nodes[nodes.length - 1];
    if (last?.kind === 'text') {
      nodes[nodes.length - 1] = { kind: 'text', text: last.text + value };
    } else {
      nodes.push({ kind: 'text', text: value });
    }
  };
  let cursor = 0;
  while (cursor < text.length) {
    const found = nextMatch(text, cursor, context);
    if (found === undefined) break;
    pushText(text.slice(cursor, found.index));
    nodes.push(found.node);
    cursor = found.end;
  }
  pushText(text.slice(cursor));
  return nodes;
}

/** Splits assistant text into plain, code, bold and italic nodes. Pure; no React. */
export function parseJoyCodeInlineMarks(text: string): JoyCodeInlineNode[] {
  return parseInline(text, { inStrong: false, inEm: false });
}

function renderNodes(nodes: readonly JoyCodeInlineNode[]): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.kind) {
      case 'text':
        return node.text;
      case 'code':
        return <code key={index}>{node.text}</code>;
      case 'strong':
        return <strong key={index}>{renderNodes(node.children)}</strong>;
      case 'em':
        return <em key={index}>{renderNodes(node.children)}</em>;
    }
  });
}

/** Renders assistant text with its marks as React elements. Text is escaped by React. */
export function JoyCodeInlineText({ text }: { readonly text: string }): ReactNode {
  return <>{renderNodes(parseJoyCodeInlineMarks(text))}</>;
}

export type JoyCodeMarkdownBlock =
  | { readonly kind: 'heading'; readonly level: 1 | 2 | 3 | 4; readonly text: string }
  | { readonly kind: 'code'; readonly language?: string; readonly code: string }
  | { readonly kind: 'table'; readonly headers: readonly string[]; readonly rows: readonly (readonly string[])[] }
  | { readonly kind: 'ul'; readonly items: readonly string[] }
  | { readonly kind: 'ol'; readonly start?: number; readonly items: readonly string[] }
  | { readonly kind: 'blockquote'; readonly lines: readonly string[] }
  | { readonly kind: 'hr' }
  | { readonly kind: 'paragraph'; readonly lines: readonly string[] };

const TABLE_SEPARATOR_RE = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/;

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableStart(lines: readonly string[], index: number): boolean {
  const header = lines[index];
  const sep = lines[index + 1];
  if (header === undefined || sep === undefined) return false;
  return header.includes('|') && TABLE_SEPARATOR_RE.test(sep);
}

/** Pure, XSS-safe Markdown block parser for Joy Code assistant replies. Zero raw HTML parsing. */
export function parseJoyCodeMarkdownBlocks(text: string): JoyCodeMarkdownBlock[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks: JoyCodeMarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trim();

    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block: ```lang ... ```
    const fenceMatch = /^```([A-Za-z0-9_+-]*)\s*$/.exec(trimmed);
    if (fenceMatch !== null) {
      const language = fenceMatch[1] || undefined;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1; // skip closing fence
      blocks.push({
        kind: 'code',
        ...(language === undefined ? {} : { language }),
        code: codeLines.join('\n'),
      });
      continue;
    }

    // Horizontal rule: --- / *** / ___
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      blocks.push({ kind: 'hr' });
      i += 1;
      continue;
    }

    // ATX heading: # .. ####
    const headingMatch = /^(#{1,4})\s+(.+?)\s*#*$/.exec(trimmed);
    if (headingMatch !== null) {
      const level = Math.min(4, headingMatch[1]!.length) as 1 | 2 | 3 | 4;
      blocks.push({ kind: 'heading', level, text: headingMatch[2] ?? '' });
      i += 1;
      continue;
    }

    // Pipe table
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(rawLine);
      i += 2; // skip header + separator
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i] ?? '';
        if (rowLine.trim().length === 0 || !rowLine.includes('|')) break;
        rows.push(splitTableRow(rowLine));
        i += 1;
      }
      blocks.push({ kind: 'table', headers, rows });
      continue;
    }

    // Blockquote: > ...
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('>')) {
        quoteLines.push((lines[i] ?? '').trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ kind: 'blockquote', lines: quoteLines });
      continue;
    }

    // Unordered list: - item / * item / • item
    if (/^[-*•]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i] ?? '')) {
        items.push((lines[i] ?? '').trim().replace(/^[-*•]\s+/, ''));
        i += 1;
      }
      blocks.push({ kind: 'ul', items });
      continue;
    }

    // Ordered list: 1. item (coalesces items separated by blank lines and preserves start number)
    const olFirst = /^(\d+)[.)]\s+/.exec(trimmed);
    if (olFirst !== null) {
      const start = Number.parseInt(olFirst[1] ?? '1', 10);
      const items: string[] = [];
      while (i < lines.length) {
        const cur = (lines[i] ?? '').trim();
        if (/^\d+[.)]\s+/.test(cur)) {
          items.push(cur.replace(/^\d+[.)]\s+/, ''));
          i += 1;
          continue;
        }
        if (cur.length === 0) {
          let lookahead = i + 1;
          while (lookahead < lines.length && (lines[lookahead] ?? '').trim().length === 0) {
            lookahead += 1;
          }
          if (lookahead < lines.length && /^\d+[.)]\s+/.test((lines[lookahead] ?? '').trim())) {
            i = lookahead;
            continue;
          }
        }
        break;
      }
      blocks.push({
        kind: 'ol',
        ...(Number.isFinite(start) && start > 1 ? { start } : {}),
        items,
      });
      continue;
    }

    // Paragraph (coalesces consecutive plain lines until next block boundary)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const line = lines[i] ?? '';
      const t = line.trim();
      if (
        t.length === 0 ||
        t.startsWith('```') ||
        /^(?:[-*_]\s*){3,}$/.test(t) ||
        /^#{1,4}\s+/.test(t) ||
        t.startsWith('>') ||
        /^[-*•]\s+/.test(t) ||
        /^\d+[.)]\s+/.test(t) ||
        isTableStart(lines, i)
      ) {
        break;
      }
      paraLines.push(line);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: 'paragraph', lines: paraLines });
    }
  }

  return blocks;
}

/** Renders Joy Code assistant Markdown safely as styled React blocks with bilingual `dir="auto"`. */
export function JoyCodeMarkdown({
  text,
  lang,
}: {
  readonly text: string;
  readonly lang?: string | undefined;
}): ReactNode {
  const blocks = parseJoyCodeMarkdownBlocks(text);
  if (blocks.length === 0) return null;

  return (
    <div className="joy-md" lang={lang}>
      {blocks.map((block, index) => {
        switch (block.kind) {
          case 'heading': {
            const Tag = `h${block.level}` as 'h1' | 'h2' | 'h3' | 'h4';
            return (
              <Tag key={index} className={`joy-md-h joy-md-h${block.level}`} dir="auto">
                <JoyCodeInlineText text={block.text} />
              </Tag>
            );
          }
          case 'code':
            return (
              <div key={index} className="joy-md-codeblock" dir="ltr">
                {block.language && <div className="joy-md-code-lang">{block.language}</div>}
                <pre>
                  <code>{block.code}</code>
                </pre>
              </div>
            );
          case 'table':
            return (
              <div key={index} className="joy-md-table-wrap">
                <table className="joy-md-table">
                  <thead>
                    <tr>
                      {block.headers.map((header, ci) => (
                        <th key={ci} dir="auto">
                          <JoyCodeInlineText text={header} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, ri) => (
                      <tr key={ri}>
                        {block.headers.map((_, ci) => (
                          <td key={ci} dir="auto">
                            <JoyCodeInlineText text={row[ci] ?? ''} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'ul':
            return (
              <ul key={index} className="joy-md-list joy-md-ul" dir="auto">
                {block.items.map((item, ii) => (
                  <li key={ii} dir="auto">
                    <JoyCodeInlineText text={item} />
                  </li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              <ol
                key={index}
                className="joy-md-list joy-md-ol"
                start={block.start}
                dir="auto"
              >
                {block.items.map((item, ii) => (
                  <li key={ii} dir="auto">
                    <JoyCodeInlineText text={item} />
                  </li>
                ))}
              </ol>
            );
          case 'blockquote':
            return (
              <blockquote key={index} className="joy-md-quote" dir="auto">
                {block.lines.map((line, li) => (
                  <p key={li} dir="auto">
                    <JoyCodeInlineText text={line} />
                  </p>
                ))}
              </blockquote>
            );
          case 'hr':
            return <hr key={index} className="joy-md-hr" />;
          case 'paragraph':
            return (
              <p key={index} className="joy-md-p" dir="auto">
                {block.lines.map((line, li) => (
                  <span key={li}>
                    {li > 0 && <br />}
                    <JoyCodeInlineText text={line} />
                  </span>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}
