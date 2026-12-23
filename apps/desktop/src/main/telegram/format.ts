/**
 * Safe Markdown-to-Telegram-HTML formatter adapted from Hermes Telegram adapter patterns.
 *
 * Security invariants:
 * - Every character of untrusted model or user text is HTML-escaped (`&`, `<`, `>`) BEFORE
 *   formatting tags are inserted, so raw HTML injection is impossible.
 * - Fenced code blocks and inline code spans are extracted first so code is preserved verbatim
 *   without bold/italic/bullet mangling.
 * - Links are NOT converted into `<a href="...">` tags (keeps `disable_web_page_preview: true`
 *   and prevents deceptive link spoofing).
 * - Intended to run per plain-text chunk AFTER `splitTelegramReplyText`, so no HTML tag is ever
 *   split across message boundaries.
 */

export const MAX_TELEGRAM_HTML_UTF16 = 4_096;

const SAFE_CODE_LANG_RE = /^[A-Za-z0-9_+#.-]{1,32}$/;
const FENCE_OPEN_RE = /^[ \t]*```([A-Za-z0-9_+#.-]{1,32})?[ \t]*$/;
const FENCE_CLOSE_RE = /^[ \t]*```[ \t]*$/;
const HEADING_RE = /^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*$/;
const HORIZONTAL_RULE_RE = /^[ \t]*([-*_])(?:\s*\1){2,}[ \t]*$/;
const BULLET_LINE_RE = /^([ \t]*)[-*][ \t]+(.+)$/;
const BLOCKQUOTE_LINE_RE = /^[ \t]*&gt;[ \t]?(.*)$/;

export function escapeTelegramHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatInlineMarkdown(escapedLine: string): string {
  let out = escapedLine;
  // Bold: **text** and __text__ (word-boundary guarded so snake_case is never mangled)
  out = out.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '<b>$1</b>');
  out = out.replace(/(?<![\p{L}\p{N}_])__(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{N}_])/gu, '<b>$1</b>');
  // Strikethrough: ~~text~~
  out = out.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '<s>$1</s>');
  // Italic: *text* (guarded so * bullets or multiplication with spaces are untouched)
  out = out.replace(/(?<!\*)\*(?=\S)([^*\n]+?)(?<=\S)\*(?!\*)/g, '<i>$1</i>');
  return out;
}

export function formatMarkdownToTelegramHtml(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, '\n');

  // 1. Extract fenced code blocks line-by-line so code stays verbatim and unclosed fences close cleanly.
  const codeBlocks: string[] = [];
  const rawLines = normalized.split('\n');
  const linesWithoutFences: string[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch !== null) {
      const lang = openMatch[1];
      const codeLines: string[] = [];
      let j = i + 1;
      while (j < rawLines.length && !FENCE_CLOSE_RE.test(rawLines[j]!)) {
        codeLines.push(rawLines[j]!);
        j += 1;
      }
      const escapedCode = escapeTelegramHtml(codeLines.join('\n'));
      const htmlBlock =
        lang !== undefined && SAFE_CODE_LANG_RE.test(lang)
          ? `<pre><code class="language-${lang}">${escapedCode}</code></pre>`
          : `<pre><code>${escapedCode}</code></pre>`;
      const token = `\uE000CB${codeBlocks.length}\uE001`;
      codeBlocks.push(htmlBlock);
      linesWithoutFences.push(token);
      i = j;
      continue;
    }
    linesWithoutFences.push(line);
  }

  // 2. Extract inline `code` spans before HTML escaping so backtick contents stay verbatim.
  const inlineCodes: string[] = [];
  const withPlaceholders = linesWithoutFences
    .join('\n')
    .replace(/`([^`\n]+)`/g, (_match, inner: string) => {
      const token = `\uE000IC${inlineCodes.length}\uE001`;
      inlineCodes.push(`<code>${escapeTelegramHtml(inner)}</code>`);
      return token;
    });

  // 3. Escape all remaining text BEFORE inserting any Telegram HTML tags.
  const escapedText = escapeTelegramHtml(withPlaceholders);

  // 4. Process block-level elements (headings, blockquotes, horizontal rules, bullets) + inline styles.
  const escapedLines = escapedText.split('\n');
  const formattedLines: string[] = [];

  for (let i = 0; i < escapedLines.length; i += 1) {
    const line = escapedLines[i]!;

    // Standalone fenced code placeholder line passes through untouched.
    if (/^\uE000CB\d+\uE001$/.test(line)) {
      formattedLines.push(line);
      continue;
    }

    // Consecutive blockquote lines (> ...) collapse into a single <blockquote>.
    const quoteMatch = BLOCKQUOTE_LINE_RE.exec(line);
    if (quoteMatch !== null) {
      const quoteLines: string[] = [formatInlineMarkdown(quoteMatch[1] ?? '')];
      let j = i + 1;
      while (j < escapedLines.length) {
        const nextMatch = BLOCKQUOTE_LINE_RE.exec(escapedLines[j]!);
        if (nextMatch === null) break;
        quoteLines.push(formatInlineMarkdown(nextMatch[1] ?? ''));
        j += 1;
      }
      formattedLines.push(`<blockquote>${quoteLines.join('\n')}</blockquote>`);
      i = j - 1;
      continue;
    }

    // Markdown headings (# .. ######) -> bold line.
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch !== null) {
      let content = headingMatch[1]!.trim();
      // Avoid redundant nested <b><b>...</b></b> when the heading itself was wrapped in **...**.
      if (content.startsWith('**') && content.endsWith('**') && content.length > 4) {
        content = content.slice(2, -2).trim();
      }
      formattedLines.push(`<b>${formatInlineMarkdown(content)}</b>`);
      continue;
    }

    // Horizontal rule -> clean visual divider.
    if (HORIZONTAL_RULE_RE.test(line)) {
      formattedLines.push('──────────');
      continue;
    }

    // Unordered bullet list (- item / * item) -> clean bullet.
    const bulletMatch = BULLET_LINE_RE.exec(line);
    if (bulletMatch !== null) {
      formattedLines.push(`${bulletMatch[1]}• ${formatInlineMarkdown(bulletMatch[2]!)}`);
      continue;
    }

    formattedLines.push(formatInlineMarkdown(line));
  }

  // 5. Restore inline code spans and fenced code blocks.
  let result = formattedLines.join('\n');
  result = result.replace(
    /\uE000IC(\d+)\uE001/g,
    (_m, idx: string) => inlineCodes[Number(idx)] ?? '',
  );
  result = result.replace(
    /\uE000CB(\d+)\uE001/g,
    (_m, idx: string) => codeBlocks[Number(idx)] ?? '',
  );
  return result;
}
