import { randomUUID } from 'node:crypto';
import { sep } from 'node:path';
import {
  projectDirectoryIdentity,
  validateProjectFolderBoundaryPath,
  type ProjectHeadCommitRequest,
} from '@joy-media/project-persistence/desktop';

interface ProjectDirectoryPickerOptions {
  readonly choose: (kind: 'open' | 'location') => Promise<string | undefined>;
  readonly register: (path: string) => Promise<unknown>;
}

export function createProjectDirectoryPicker({ choose, register }: ProjectDirectoryPickerOptions) {
  let choosing = false;
  let location:
    | {
        readonly token: string;
        readonly root: string;
        readonly parentIdentity: string;
        request?: string;
      }
    | undefined;

  return {
    async pick(kind: 'open' | 'location'): Promise<unknown> {
      if (choosing) return { kind: 'cancelled' };
      choosing = true;
      try {
        const path = await choose(kind);
        if (path === undefined) return { kind: 'cancelled' };
        if (kind === 'open') return await register(path);
        if (
          path.split(sep).some((part) => {
            const name = part.toLowerCase();
            return name.endsWith('.joyproj') || name === '.joy-trash';
          })
        )
          return { kind: 'error', code: 'project-container' };
        const boundary = validateProjectFolderBoundaryPath(path, path, {
          allowRootSelf: true,
          requireExists: true,
          requireJoyprojSuffix: false,
        });
        if (!boundary.ok) return { kind: 'error', code: boundary.code };
        const root = boundary.value.canonicalPath;
        const parentIdentity = projectDirectoryIdentity(root);
        if (parentIdentity === undefined) return { kind: 'error', code: 'unsafe-path' };
        location = { token: randomUUID(), root, parentIdentity };
        return { kind: 'selected', token: location.token, path: root };
      } finally {
        choosing = false;
      }
    },
    locationFor(
      token: string,
      commit: Pick<ProjectHeadCommitRequest, 'projectId' | 'requestKey'>,
    ): { readonly root: string; readonly parentIdentity: string } | undefined {
      if (location?.token !== token) return undefined;
      const request = JSON.stringify([commit.projectId, commit.requestKey]);
      if (location.request !== undefined && location.request !== request) return undefined;
      location.request = request;
      return { root: location.root, parentIdentity: location.parentIdentity };
    },
  };
}
