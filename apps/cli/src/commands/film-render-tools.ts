import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative } from 'node:path';

type FilmTools = { readonly ffmpeg: string; readonly ffprobe: string };

// Pin a co-installed executable pair before a child switches to the render directory.
// PATH is supplied by the operator. Never try the current directory or a relative entry.
export function resolveFilmTools(searchPath: string, cwd = process.cwd()): FilmTools {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const current = realpathSync(cwd);
  for (const entry of searchPath.split(delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(dir) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(dir))) continue;
    try {
      const base = realpathSync(dir);
      if (!relative(current, base)) continue;
      const executable = (name: string) => {
        const file = realpathSync(join(base, name + suffix));
        if (!statSync(file).isFile()) throw new Error('not a file');
        accessSync(file, constants.X_OK);
        return file;
      };
      const ffmpeg = executable('ffmpeg'),
        ffprobe = executable('ffprobe');
      if (!relative(dirname(ffmpeg), dirname(ffprobe)) && relative(current, dirname(ffmpeg)))
        return { ffmpeg, ffprobe };
    } catch {
      continue;
    }
  }
  throw new Error(
    'MEDIA_TOOLS_UNAVAILABLE: Install ffmpeg and ffprobe together in an absolute PATH directory.',
  );
}
let cached: FilmTools | undefined;
export function filmTools() {
  return (cached ??= resolveFilmTools(process.env.PATH ?? ''));
}
