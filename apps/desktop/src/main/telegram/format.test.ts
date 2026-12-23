import { describe, expect, it } from 'vitest';
import { escapeTelegramHtml, formatMarkdownToTelegramHtml } from './format.js';

describe('Telegram HTML formatting', () => {
  it('escapes raw HTML characters safely so untrusted text can never inject tags', () => {
    expect(escapeTelegramHtml('<script>alert("x") & <b>hi</b></script>')).toBe(
      '&lt;script&gt;alert("x") &amp; &lt;b&gt;hi&lt;/b&gt;&lt;/script&gt;',
    );
    expect(formatMarkdownToTelegramHtml('Use <img src=x onerror=1> & <b>raw</b>')).toBe(
      'Use &lt;img src=x onerror=1&gt; &amp; &lt;b&gt;raw&lt;/b&gt;',
    );
  });

  it('converts headings, bold, italic, strikethrough, bullets, blockquotes, inline code, and fenced code blocks', () => {
    const md = [
      '# Cut Summary',
      '',
      '- **Opener**: trim to *6 seconds* (~~9 seconds~~)',
      '- Use `fade_in_fast` and keep snake_case_name intact',
      '',
      '> Keep the audio peak below -6dB & clean.',
      '> Second quote line.',
      '',
      '```ts',
      'const x = a < b && c > d; // **not bold**',
      '```',
    ].join('\n');

    const html = formatMarkdownToTelegramHtml(md);
    expect(html).toContain('<b>Cut Summary</b>');
    expect(html).toContain('• <b>Opener</b>: trim to <i>6 seconds</i> (<s>9 seconds</s>)');
    expect(html).toContain('• Use <code>fade_in_fast</code> and keep snake_case_name intact');
    expect(html).toContain(
      '<blockquote>Keep the audio peak below -6dB &amp; clean.\nSecond quote line.</blockquote>',
    );
    expect(html).toContain(
      '<pre><code class="language-ts">const x = a &lt; b &amp;&amp; c &gt; d; // **not bold**</code></pre>',
    );
  });

  it('handles Persian RTL text with ZWNJ, emoji, unclosed code fences, and leaves plain sentences unchanged', () => {
    expect(formatMarkdownToTelegramHtml('Cut the blue door opener to six seconds.')).toBe(
      'Cut the blue door opener to six seconds.',
    );

    const persian = '## خلاصه تدوین\n- **سکانس\u200Cاول**: کوتاه\u200Cسازی به ۶ ثانیه 🎬';
    const persianHtml = formatMarkdownToTelegramHtml(persian);
    expect(persianHtml).toBe(
      '<b>خلاصه تدوین</b>\n• <b>سکانس\u200Cاول</b>: کوتاه\u200Cسازی به ۶ ثانیه 🎬',
    );

    const unclosed = '```json\n{"ok": true}';
    expect(formatMarkdownToTelegramHtml(unclosed)).toBe(
      '<pre><code class="language-json">{"ok": true}</code></pre>',
    );
  });
});
