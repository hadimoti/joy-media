// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluatePresenceContextSwitch,
  migrateLegacyPresenceIntent,
  WORKING_TARGET_MIGRATION_SPECS,
} from './agent-surface-specs.js';
import {
  createPresenceGeometryObserver,
  resolveWorkingDrawerTarget,
} from './agent-presence-flight.js';
import { describeHostRpcPresence } from './joy-agent/presence-dispatch-bridge.js';

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('6E-02: working target migration, legacy caption intent & pinned context guard', () => {
  it('covers all 8 working destinations and migrates legacy media caption/audio intents without rewriting history', () => {
    for (const surface of [
      'composer',
      'timeline',
      'captions',
      'inspector',
      'effects',
      'media',
      'monitor',
      'scene3d',
    ] as const) {
      expect(WORKING_TARGET_MIGRATION_SPECS[surface].preferredSelectors.length).toBeGreaterThan(0);
    }

    const captionMigration = migrateLegacyPresenceIntent({
      panelId: 'media',
      sectionId: 'captions',
      operationKind: 'caption.setSegmentText',
    });
    expect(captionMigration).toEqual({
      migrated: true,
      surface: 'captions',
      panelId: 'timeline',
      sectionId: 'cc',
      fallbackSurface: 'timeline',
      rewrittenHistory: false,
    });

    const rpcCaption = describeHostRpcPresence('media_transcript', {});
    expect(rpcCaption?.target).toEqual({ panelId: 'timeline', sectionId: 'cc' });

    const mixerMigration = migrateLegacyPresenceIntent({
      panelId: 'media',
      sectionId: 'audio',
      audioIntent: 'mixer',
    });
    expect(mixerMigration.panelId).toBe('timeline');
    expect(mixerMigration.sectionId).toBe('mixer');
    expect(mixerMigration.rewrittenHistory).toBe(false);

    const enhanceAudio = migrateLegacyPresenceIntent({
      panelId: 'media',
      sectionId: 'audio',
      audioIntent: 'enhance',
    });
    expect(enhanceAudio.panelId).toBe('effects');
    expect(enhanceAudio.rewrittenHistory).toBe(false);
  });

  it('refuses tab-only existence as proof of a visible drawer and uses parent or stationary fallback', () => {
    // Only a tab header exists — the actual drawer body is NOT mounted/visible!
    const tab = document.createElement('button');
    tab.className = 'panel-tab';
    tab.setAttribute('data-panel-id', 'captions');
    tab.getBoundingClientRect = () => rect(10, 10, 90, 28);
    document.body.append(tab);

    const tabOnly = resolveWorkingDrawerTarget(document, 'captions');
    expect(tabOnly.verified).toBe(false);
    expect(tabOnly.granularity).toBe('stationary');

    // Mounting the parent Timeline body allows verified parent fallback!
    const timeline = document.createElement('div');
    timeline.setAttribute('data-joy-surface', 'timeline');
    timeline.getBoundingClientRect = () => rect(0, 500, 1200, 240);
    document.body.append(timeline);

    const parentFallback = resolveWorkingDrawerTarget(document, 'captions', 'timeline');
    expect(parentFallback.verified).toBe(true);
    expect(parentFallback.granularity).toBe('parent');
    if (parentFallback.verified) expect(parentFallback.element).toBe(timeline);
  });

  it('never switches pinned user context for animation and retains last working tab on return', () => {
    const pinned = evaluatePresenceContextSwitch({
      pinnedByUser: true,
      lastWorkingTab: 'inspector',
      requestedPanel: 'timeline',
      autoOpenRequested: true,
    });
    expect(pinned.allowContextSwitch).toBe(false);
    expect(pinned.retainedWorkingTab).toBe('inspector');

    const unpinned = evaluatePresenceContextSwitch({
      pinnedByUser: false,
      lastWorkingTab: 'media',
      requestedPanel: 'timeline',
      autoOpenRequested: true,
    });
    expect(unpinned.allowContextSwitch).toBe(true);
    expect(unpinned.retainedWorkingTab).toBe('media');
  });
});

describe('6E-03: coalesced single-rAF geometry observation, target loss & complete lifecycle cleanup', () => {
  it('coalesces burst resize/scroll/mutation/external events into one rAF callback and disposes cleanly with zero ghost updates', () => {
    const queuedFrames = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextId++;
      queuedFrames.set(id, cb);
      return id;
    });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      queuedFrames.delete(id);
    });

    let externalListener: (() => void) | undefined;
    const externalUnsub = vi.fn(() => {
      externalListener = undefined;
    });
    const onFrame = vi.fn();
    const root = document.createElement('div');
    document.body.append(root);

    const observer = createPresenceGeometryObserver({
      root,
      onFrame,
      subscribeExternal: (listener) => {
        externalListener = listener;
        return externalUnsub;
      },
    });
    expect(observer.activeSubscriptionCount()).toBeGreaterThan(0);

    // Burst 5 triggers across resize, scroll, external timeline, and manual schedule -> exactly ONE rAF queued!
    window.dispatchEvent(new Event('resize'));
    window.dispatchEvent(new Event('scroll'));
    externalListener?.();
    observer.schedule();
    observer.schedule();

    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(onFrame).toHaveBeenCalledTimes(0);

    // Flush the single coalesced animation frame.
    for (const [id, cb] of [...queuedFrames]) {
      queuedFrames.delete(id);
      cb(16);
    }
    expect(onFrame).toHaveBeenCalledTimes(1);

    // Queue another frame then dispose BEFORE it fires -> cancelled cleanly, zero ghost callback!
    observer.schedule();
    observer.dispose();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(externalUnsub).toHaveBeenCalledTimes(1);
    expect(observer.activeSubscriptionCount()).toBe(0);

    // Post-dispose events produce zero new frames or callbacks.
    window.dispatchEvent(new Event('resize'));
    window.dispatchEvent(new Event('scroll'));
    observer.schedule();
    expect(onFrame).toHaveBeenCalledTimes(1);
  });
});
