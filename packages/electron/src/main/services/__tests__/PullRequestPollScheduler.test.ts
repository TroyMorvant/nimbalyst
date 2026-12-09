// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getAllWindows } = vi.hoisted(() => ({ getAllWindows: vi.fn() }));

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows } }));
vi.mock('electron-log/main', () => ({
  default: { scope: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));

import { PullRequestPollScheduler } from '../PullRequestPollScheduler';

import type { RepoRef } from '../../../shared/sourceHost';

const REPO: RepoRef = { provider: 'github', host: 'github.com', path: 'owner/repo' };

describe('PullRequestPollScheduler issue lane', () => {
  const send = vi.fn();
  const listPullRequests = vi.fn();
  const listIssues = vi.fn();
  const getIssuePollCursor = vi.fn();
  const setIssuePollCursor = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-11T12:00:00Z'));
    send.mockReset();
    listPullRequests.mockReset().mockResolvedValue([]);
    listIssues.mockReset().mockResolvedValue([]);
    getIssuePollCursor.mockReset().mockResolvedValue(null);
    setIssuePollCursor.mockReset().mockResolvedValue(undefined);
    getAllWindows.mockReturnValue([{ isDestroyed: () => false, webContents: { send } }]);
  });

  it('keeps PR cadence unchanged and uses since after the first issue poll', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const scheduler = new PullRequestPollScheduler(() => ({
      listPullRequests,
      listIssues,
      getIssuePollCursor,
      setIssuePollCursor,
    }) as never);

    scheduler.start('/workspace', '/workspace', REPO);
    expect(intervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 5 * 60_000);
    scheduler.setFocus('/workspace', true);
    expect(intervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 60_000);

    await scheduler.pollNow('/workspace');
    vi.setSystemTime(new Date('2026-08-11T12:00:01Z'));
    await scheduler.pollNow('/workspace');

    expect(listPullRequests).toHaveBeenCalledTimes(2);
    expect(listPullRequests).toHaveBeenNthCalledWith(1, '/workspace', REPO, {
      state: 'open',
    });
    expect(listIssues).toHaveBeenCalledTimes(2);
    expect(listIssues.mock.calls[0][2]).toMatchObject({ state: 'all' });
    expect(listIssues.mock.calls[0][2].since).toBeUndefined();
    expect(listIssues.mock.calls[1][2]).toEqual({
      state: 'all',
      since: '2026-08-11T12:00:00.000Z',
    });
    expect(getIssuePollCursor).toHaveBeenCalledTimes(1);
    expect(setIssuePollCursor).toHaveBeenNthCalledWith(
      1,
      '/workspace',
      REPO,
      Date.parse('2026-08-11T12:00:00Z'),
    );
    expect(send).toHaveBeenCalledWith('pr:list-updated', {
      workspacePath: '/workspace',
      remote: 'owner/repo',
    });
    expect(send).toHaveBeenCalledWith('issue:list-updated', {
      workspacePath: '/workspace',
      remote: 'owner/repo',
    });

    scheduler.stopAll();
    vi.useRealTimers();
  });

  it('restores the persisted issue cursor after the scheduler is rebuilt', async () => {
    getIssuePollCursor.mockResolvedValue(Date.parse('2026-08-10T09:30:00Z'));
    const scheduler = new PullRequestPollScheduler(() => ({
      listPullRequests,
      listIssues,
      getIssuePollCursor,
      setIssuePollCursor,
    }) as never);

    scheduler.start('/workspace', '/workspace', REPO);
    await scheduler.pollNow('/workspace');

    expect(listIssues).toHaveBeenCalledWith('/workspace', REPO, {
      state: 'all',
      since: '2026-08-10T09:30:00.000Z',
    });
    scheduler.stopAll();
    vi.useRealTimers();
  });

  it('polls with the RepoRef it was started with and re-arms only when the repo key changes', async () => {
    const ghe: RepoRef = { provider: 'github', host: 'ghe.corp', path: 'team/app' };
    const getProvider = vi.fn(() => ({
      listPullRequests,
      listIssues,
      getIssuePollCursor,
      setIssuePollCursor,
    }) as never);
    const scheduler = new PullRequestPollScheduler(getProvider);

    scheduler.start('/workspace', '/workspace', ghe);
    await scheduler.pollNow('/workspace');
    expect(getProvider).toHaveBeenCalledWith('github');
    expect(listPullRequests).toHaveBeenCalledWith('/workspace', ghe, { state: 'open' });
    expect(listIssues.mock.calls[0][1]).toEqual(ghe);
    expect(send).toHaveBeenCalledWith('pr:list-updated', { workspacePath: '/workspace', remote: 'team/app' });

    // Same repo key (case-insensitive host/path): the issue cursor stays loaded.
    scheduler.start('/workspace', '/workspace', { ...ghe, host: 'GHE.corp', path: 'Team/App' });
    await scheduler.pollNow('/workspace');
    expect(getIssuePollCursor).toHaveBeenCalledTimes(1);

    // Same path on another host is a different repo: re-armed, cursor reloaded.
    scheduler.start('/workspace', '/workspace', REPO);
    await scheduler.pollNow('/workspace');
    expect(getIssuePollCursor).toHaveBeenCalledTimes(2);
    expect(listPullRequests).toHaveBeenLastCalledWith('/workspace', REPO, { state: 'open' });

    scheduler.stopAll();
    vi.useRealTimers();
  });
});
