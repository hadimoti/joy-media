import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUNDLED_MODEL_MISSING_REASON,
  createLiveDesktopRuntimeAuthority,
} from './desktop-runtime-authority.js';
import { defaultUnavailableRuntimeStates } from './local-runtime-registry.js';

const mockGetDesktopWorkerStatus = vi.fn();
const mockIsDesktopHost = vi.fn();
const mockWorkers = vi.fn();

vi.mock('./desktop-client.js', () => ({
  getDesktopWorkerStatus: (...args: unknown[]) => mockGetDesktopWorkerStatus(...args),
  isDesktopHost: (...args: unknown[]) => mockIsDesktopHost(...args),
}));

vi.mock('./control-plane-client.js', () => ({
  BrowserControlPlaneClient: class {
    workers(...args: unknown[]) {
      return mockWorkers(...args);
    }
  },
}));

describe('createLiveDesktopRuntimeAuthority', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('reports connected GPU worker without falsely claiming worker is not running', async () => {
    mockIsDesktopHost.mockReturnValue(true);
    mockGetDesktopWorkerStatus.mockResolvedValue({ connection: 'online' });
    mockWorkers.mockResolvedValue([
      {
        id: 'w-1',
        paired: true,
        revoked: false,
        lastSeenAt: Date.now(),
        capabilities: ['asset.thumbnail', 'render.preview.gpu'],
      },
    ]);

    const states = await createLiveDesktopRuntimeAuthority().inspectAll();
    expect(states.length).toBeGreaterThan(0);
    for (const state of states) {
      expect(state.hardwareSummary).toBe('Local worker connected · GPU ready');
      expect(state.reason).toBe(BUNDLED_MODEL_MISSING_REASON);
      expect(state.reason).not.toContain('not running');
    }
  });

  it('reports connected worker without GPU ready when no GPU capability is present', async () => {
    mockIsDesktopHost.mockReturnValue(true);
    mockGetDesktopWorkerStatus.mockResolvedValue({ connection: 'online' });
    mockWorkers.mockResolvedValue([
      {
        id: 'w-1',
        paired: true,
        revoked: false,
        lastSeenAt: Date.now(),
        capabilities: ['asset.thumbnail', 'render.export'],
      },
    ]);

    const states = await createLiveDesktopRuntimeAuthority().inspectAll();
    expect(states[0]?.hardwareSummary).toBe('Local worker connected');
    expect(states[0]?.reason).toBe(BUNDLED_MODEL_MISSING_REASON);
  });

  it('falls back to default unavailable states when worker is offline', async () => {
    mockIsDesktopHost.mockReturnValue(true);
    mockGetDesktopWorkerStatus.mockResolvedValue({ connection: 'offline' });
    mockWorkers.mockResolvedValue([]);

    const states = await createLiveDesktopRuntimeAuthority().inspectAll();
    expect(states).toEqual(defaultUnavailableRuntimeStates());
  });

  it('falls back to default unavailable states outside desktop host', async () => {
    mockIsDesktopHost.mockReturnValue(false);

    const states = await createLiveDesktopRuntimeAuthority().inspectAll();
    expect(states).toEqual(defaultUnavailableRuntimeStates());
    expect(mockGetDesktopWorkerStatus).not.toHaveBeenCalled();
  });
});
