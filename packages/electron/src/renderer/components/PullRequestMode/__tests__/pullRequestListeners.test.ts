// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';
import { ghCliStatusAtom, sourceHostAtom } from '../../../store/atoms/pullRequests';
import { initPullRequestListeners, loadCliStatus, probeSourceHost, refreshSourceHost } from '../../../store/listeners/pullRequestListeners';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const api = {
  prDetectRemote: vi.fn(),
  sourceHostResolve: vi.fn(),
  prCliStatus: vi.fn(),
  ghCliStatus: vi.fn(),
  onGhCliStatusChanged: vi.fn(() => () => {}),
  onPrListUpdated: vi.fn(() => () => {}),
};

describe('pullRequestListeners source-host resolution', () => {
  let dispose: (() => void) | null = null;

  beforeEach(() => {
    for (const fn of Object.values(api)) fn.mockReset();
    api.onGhCliStatusChanged.mockReturnValue(() => {});
    api.onPrListUpdated.mockReturnValue(() => {});
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: api });
    store.set(sourceHostAtom, null);
    store.set(ghCliStatusAtom, null);
    store.set(activeWorkspacePathAtom, '/ws-a');
  });

  afterEach(() => {
    dispose?.();
    dispose = null;
  });

  it('publishes unresolved for an unknown-host workspace and never probes or asks for CLI status', async () => {
    api.prDetectRemote.mockResolvedValue({
      success: true,
      data: { status: 'unresolved', host: 'git.corp', path: 'team/app' },
    });

    dispose = initPullRequestListeners();

    await vi.waitFor(() =>
      expect(store.get(sourceHostAtom)).toEqual({
        workspacePath: '/ws-a',
        resolution: { status: 'unresolved', host: 'git.corp', path: 'team/app' },
      }),
    );
    expect(api.prDetectRemote).toHaveBeenCalledWith('/ws-a');
    expect(api.sourceHostResolve).not.toHaveBeenCalled();
    expect(api.prCliStatus).not.toHaveBeenCalled();
    expect(api.ghCliStatus).not.toHaveBeenCalled();
  });

  it('does not let a late resolve for the previous workspace overwrite the new one', async () => {
    const lateA = deferred<unknown>();
    api.prDetectRemote.mockImplementation((workspacePath: string) =>
      workspacePath === '/ws-a'
        ? lateA.promise
        : Promise.resolve({
            success: true,
            data: { status: 'resolved', repo: { provider: 'github', host: 'github.com', path: 'o/b' } },
          }),
    );

    dispose = initPullRequestListeners();
    store.set(activeWorkspacePathAtom, '/ws-b');
    await vi.waitFor(() => expect(store.get(sourceHostAtom)?.workspacePath).toBe('/ws-b'));

    lateA.resolve({
      success: true,
      data: { status: 'resolved', repo: { provider: 'github', host: 'github.com', path: 'o/a' } },
    });
    await lateA.promise;
    await Promise.resolve();

    expect(store.get(sourceHostAtom)).toEqual({
      workspacePath: '/ws-b',
      resolution: { status: 'resolved', repo: { provider: 'github', host: 'github.com', path: 'o/b' } },
    });
    expect(api.sourceHostResolve).not.toHaveBeenCalled();
    expect(api.prCliStatus).not.toHaveBeenCalled();
  });

  it('loadCliStatus asks for the repo host and drops a result for a workspace that is no longer active', async () => {
    const repo = { provider: 'github' as const, host: 'ghe.corp', path: 'team/app' };
    store.set(sourceHostAtom, { workspacePath: '/ws-a', resolution: { status: 'resolved', repo } });
    api.prCliStatus.mockResolvedValue({ success: true, data: { installed: true, authed: true, host: 'ghe.corp' } });

    await loadCliStatus('/ws-a', repo);
    expect(api.prCliStatus).toHaveBeenCalledWith('github', 'ghe.corp');
    expect(store.get(ghCliStatusAtom)).toEqual({ installed: true, authed: true, host: 'ghe.corp' });

    store.set(ghCliStatusAtom, null);
    const late = loadCliStatus('/ws-a', repo);
    store.set(activeWorkspacePathAtom, '/ws-b');
    await late;
    expect(store.get(ghCliStatusAtom)).toBeNull();
  });

  it('clears the cached CLI status when the active workspace changes, so another project never shows it', async () => {
    api.prDetectRemote.mockResolvedValue({ success: true, data: { status: 'none' } });
    dispose = initPullRequestListeners();
    await vi.waitFor(() => expect(api.prDetectRemote).toHaveBeenCalledWith('/ws-a'));

    store.set(ghCliStatusAtom, { installed: true, authed: false, host: 'github.com' });
    store.set(activeWorkspacePathAtom, '/ws-b');

    expect(store.get(ghCliStatusAtom)).toBeNull();
  });

  it('refreshSourceHost re-detects and publishes for the active workspace', async () => {
    api.prDetectRemote.mockResolvedValue({ success: true, data: { status: 'none' } });

    await refreshSourceHost('/ws-a');

    expect(api.prDetectRemote).toHaveBeenCalledWith('/ws-a');
    expect(store.get(sourceHostAtom)).toEqual({ workspacePath: '/ws-a', resolution: { status: 'none' } });
  });

  it('probeSourceHost passes refresh through so a recheck re-probes the host', async () => {
    const resolved = { status: 'resolved', repo: { provider: 'github', host: 'git.corp', path: 'team/app' } };
    api.sourceHostResolve.mockResolvedValue({ success: true, data: resolved });

    await probeSourceHost('/ws-a', { refresh: true });

    expect(api.sourceHostResolve).toHaveBeenCalledWith('/ws-a', { probe: true, refresh: true });
    expect(store.get(sourceHostAtom)).toEqual({ workspacePath: '/ws-a', resolution: resolved });
  });

  it('probeSourceHost without refresh does not ask for one', async () => {
    api.sourceHostResolve.mockResolvedValue({ success: true, data: { status: 'none' } });

    await probeSourceHost('/ws-a');

    expect(api.sourceHostResolve).toHaveBeenCalledWith('/ws-a', { probe: true });
  });

  it('refreshSourceHost does nothing for a workspace that is not active', async () => {
    api.prDetectRemote.mockResolvedValue({ success: true, data: { status: 'none' } });

    await refreshSourceHost('/ws-other');

    expect(store.get(sourceHostAtom)).toBeNull();
  });
});
