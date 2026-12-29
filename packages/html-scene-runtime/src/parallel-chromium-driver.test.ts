import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  openCalls: 0,
  livePages: 0,
  peakLivePages: 0,
  openingNow: 0,
  peakOpeningNow: 0,
  firstSeekStarted: undefined as (() => void) | undefined,
  releaseFirstSeek: undefined as (() => void) | undefined,
  failFirstOpen: false,
  glContextsPerPage: 1,
  onGlCount: undefined as (() => Promise<void> | void) | undefined,
  closedWhileBusy: 0,
}));

const tinyPng = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f8cfc0f01f00050001ff89993d1d0000000049454e44ae426082',
  'hex',
);

vi.mock('playwright-core', () => ({
  chromium: {
    executablePath: () => '',
    launch: vi.fn(async () => ({
      isConnected: () => true,
      close: vi.fn(async () => {}),
    })),
  },
}));

vi.mock('./vendor/openfilm/browser-memory.js', async () => {
  const actual = (await vi.importActual('./vendor/openfilm/browser-memory.js')) as Record<
    string,
    unknown
  >;
  return {
    ...actual,
    guard: () => ({ stop: () => {} }),
    memoryError: () => null,
  };
});

vi.mock('./vendor/openfilm/host.js', () => ({
  FilmPage: {
    open: vi.fn(async () => {
      state.openCalls += 1;
      state.openingNow += 1;
      state.peakOpeningNow = Math.max(state.peakOpeningNow, state.openingNow);
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (state.failFirstOpen) {
        state.failFirstOpen = false;
        state.openingNow -= 1;
        throw new Error('simulated open failure');
      }
      state.openingNow -= 1;
      state.livePages += 1;
      state.peakLivePages = Math.max(state.peakLivePages, state.livePages);
      const seekIndex = state.openCalls;
      let seeking = false;
      return {
        glContextCount: async () => {
          await state.onGlCount?.();
          return state.glContextsPerPage;
        },
        seek: async () => {
          seeking = true;
          try {
            if (seekIndex === 1 && state.releaseFirstSeek !== undefined) {
              state.firstSeekStarted?.();
              await new Promise<void>((resolve) => {
                state.releaseFirstSeek = resolve;
              });
            } else {
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            return { orphanedOverrideSelectors: [] };
          } finally {
            seeking = false;
          }
        },
        capture: async () => tinyPng,
        collectDiagnostics: () => ({ consoleErrors: [], missingAssets: [] }),
        close: async () => {
          if (seeking) state.closedWhileBusy += 1;
          state.livePages = Math.max(0, state.livePages - 1);
        },
      };
    }),
  },
}));

import { ParallelChromiumSceneDriver } from './parallel-chromium-driver.js';

function makeRequest(sceneId: string, frameIndex: number) {
  return {
    sceneId,
    entryUrl: `http://127.0.0.1:4173/${sceneId}.html`,
    width: 1,
    height: 1,
    transparentBackground: true,
    frameIndex,
    timeSeconds: frameIndex / 30,
  };
}

describe('ParallelChromiumSceneDriver strict pool cap', () => {
  afterEach(() => {
    state.openCalls = 0;
    state.livePages = 0;
    state.peakLivePages = 0;
    state.openingNow = 0;
    state.peakOpeningNow = 0;
    state.firstSeekStarted = undefined;
    state.releaseFirstSeek = undefined;
    state.failFirstOpen = false;
    state.glContextsPerPage = 1;
    state.onGlCount = undefined;
    state.closedWhileBusy = 0;
  });

  it('never exceeds maxWorkers during concurrent opens and wakes waiters on page release', async () => {
    const driver = new ParallelChromiumSceneDriver({
      executablePath: 'fake-chrome',
      maxWorkers: 1,
      readWindowsMemory: () => ({ free: 8 * 1024 ** 3, commit: 8 * 1024 ** 3 }),
    });

    try {
      const results = await Promise.all([
        driver.renderFrame(makeRequest('scene-a', 0)),
        driver.renderFrame(makeRequest('scene-b', 1)),
        driver.renderFrame(makeRequest('scene-c', 2)),
      ]);
      expect(results).toHaveLength(3);
      expect(state.peakOpeningNow).toBe(1);
      expect(state.peakLivePages).toBe(1);
    } finally {
      await driver.dispose();
    }
  });

  it('wakes waiters when an opening page fails', async () => {
    state.failFirstOpen = true;
    const driver = new ParallelChromiumSceneDriver({
      executablePath: 'fake-chrome',
      maxWorkers: 1,
      readWindowsMemory: () => ({ free: 8 * 1024 ** 3, commit: 8 * 1024 ** 3 }),
    });

    try {
      const [first, second] = await Promise.allSettled([
        driver.renderFrame(makeRequest('scene-fail', 0)),
        driver.renderFrame(makeRequest('scene-ok', 1)),
      ]);
      expect(first.status).toBe('rejected');
      expect(second.status).toBe('fulfilled');
      expect(state.peakOpeningNow).toBe(1);
      expect(state.peakLivePages).toBe(1);
    } finally {
      await driver.dispose();
    }
  });

  it('re-checks busy status before evicting a page in #enforceWebGlBudget (R11-BUG-04)', async () => {
    const driver = new ParallelChromiumSceneDriver({
      executablePath: 'fake-chrome',
      maxWorkers: 2,
      readWindowsMemory: () => ({ free: 8 * 1024 ** 3, commit: 8 * 1024 ** 3 }),
    });
    try {
      // Seed one idle page in pool for scene-a with high GL context count.
      await driver.renderFrame(makeRequest('scene-a', 0));
      state.glContextsPerPage = 100;
      let triggeredConcurrentAcquire = false;
      state.onGlCount = async () => {
        if (triggeredConcurrentAcquire) return;
        triggeredConcurrentAcquire = true;
        // Concurrently re-acquire scene-a while #enforceWebGlBudget awaits glContextCount().
        void driver.renderFrame(makeRequest('scene-a', 1));
        await new Promise((resolve) => setTimeout(resolve, 2));
      };
      await driver.renderFrame(makeRequest('scene-b', 0));
      expect(state.closedWhileBusy).toBe(0);
    } finally {
      await driver.dispose();
    }
  });
});
