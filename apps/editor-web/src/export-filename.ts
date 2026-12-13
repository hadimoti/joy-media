/** Keep project titles readable while removing characters invalid in Windows filenames. */
export function exportProjectFilenameStem(title: string): string | undefined {
  const stem = [...title.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').trim()]
    .slice(0, 100)
    .join('')
    .replace(/[. ]+$/u, '');
  if (stem === '') return undefined;
  return /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/iu.test(stem)
    ? `_${stem}`
    : stem;
}
