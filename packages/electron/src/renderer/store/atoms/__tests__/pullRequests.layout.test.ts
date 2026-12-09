// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import {
  initPrModeLayout,
  prModeLayoutAtom,
  providerUiFor,
  setPrModeLayoutAtom,
} from '../pullRequests';

describe('PR mode layout persistence', () => {
  const invoke = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    invoke.mockReset();
    vi.stubGlobal('window', { electronAPI: { invoke } });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('hydrates new chat fields from defaults for an older persisted record', async () => {
    invoke.mockResolvedValueOnce({
      prModeLayout: {
        activeFilters: ['closed'],
        sidebarWidth: 280,
      },
    });

    await initPrModeLayout('/workspace');

    expect(store.get(prModeLayoutAtom)).toMatchObject({
      activeGithubList: 'prs',
      activeFilters: ['closed'],
      selectedIssueItemId: null,
      sidebarWidth: 280,
      chatWidth: 350,
      chatCollapsed: false,
    });
  });

  it('persists chat width and collapse state with the existing layout record', async () => {
    invoke.mockResolvedValueOnce({});
    await initPrModeLayout('/workspace');

    store.set(setPrModeLayoutAtom, {
      chatWidth: 420,
      chatCollapsed: true,
    });
    await vi.advanceTimersByTimeAsync(300);

    expect(invoke).toHaveBeenCalledWith(
      'workspace:update-state',
      '/workspace',
      {
        prModeLayout: expect.objectContaining({
          chatWidth: 420,
          chatCollapsed: true,
        }),
      },
    );
  });
});

describe('providerUiFor', () => {
  const resolved = (provider: 'github' | 'gitlab') => ({
    workspacePath: '/ws',
    resolution: { status: 'resolved' as const, repo: { provider, host: `${provider}.corp`, path: 'o/r' } },
  });

  it('uses the resolved provider and falls back to GitHub labels otherwise', () => {
    expect(providerUiFor(resolved('gitlab'), '/ws').providerName).toBe('GitLab');
    expect(providerUiFor(resolved('github'), '/ws').providerName).toBe('GitHub');
    expect(providerUiFor(null, '/ws').providerName).toBe('GitHub');
    expect(providerUiFor(resolved('gitlab'), '/other').providerName).toBe('GitHub');
    expect(providerUiFor({ workspacePath: '/ws', resolution: { status: 'unresolved', host: 'h', path: 'p' } }, '/ws').providerName)
      .toBe('GitHub');
  });
});
