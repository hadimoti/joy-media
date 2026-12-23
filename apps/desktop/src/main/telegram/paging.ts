/**
 * Clean line-aware paging helper for long Telegram command outputs (/diff, /history, /jobs, /context).
 */
import { escapeTelegramHtml } from './format.js';

export const DEFAULT_TELEGRAM_PAGE_CHARS = 3_100;

export function paginateTelegramText(
  rawText: string,
  maxCharsPerPage = DEFAULT_TELEGRAM_PAGE_CHARS,
): readonly string[] {
  const clean = rawText.trim();
  if (clean.length === 0) return ['(empty)'];
  if (clean.length <= maxCharsPerPage) return [clean];

  const lines = clean.split('\n');
  const pages: string[] = [];
  let current = '';

  for (const line of lines) {
    const piece = line.length > maxCharsPerPage ? `${line.slice(0, maxCharsPerPage - 3)}...` : line;
    const candidate = current.length === 0 ? piece : `${current}\n${piece}`;
    if (candidate.length > maxCharsPerPage && current.length > 0) {
      pages.push(current);
      current = piece;
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) pages.push(current);
  return pages.length > 0 ? pages : [clean.slice(0, maxCharsPerPage)];
}

export function renderPagedBlock(input: {
  readonly title: string;
  readonly pages: readonly string[];
  readonly pageIndex: number;
  readonly codeBlock?: boolean | undefined;
}): { readonly plain: string; readonly html: string } {
  const safeIdx = Math.max(0, Math.min(input.pageIndex, input.pages.length - 1));
  const body = input.pages[safeIdx] ?? '';
  const pageTag = input.pages.length > 1 ? ` (${safeIdx + 1}/${input.pages.length})` : '';
  const plain = `${input.title}${pageTag}\n\n${body}`;
  const htmlBody = input.codeBlock
    ? `<pre>${escapeTelegramHtml(body)}</pre>`
    : escapeTelegramHtml(body);
  const html = `<b>${escapeTelegramHtml(input.title)}${escapeTelegramHtml(pageTag)}</b>\n\n${htmlBody}`;
  return { plain, html };
}
