// @vitest-environment node
import { EventEmitter } from 'node:events';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  spawn: vi.fn(),
  detectSourceRemote: vi.fn(),
  getSourceHostOverride: vi.fn(),
  setSourceHostOverride: vi.fn(),
  worktreeStore: {
    findByPullRequest: vi.fn(),
    linkPullRequest: vi.fn(),
    create: vi.fn(),
    get: vi.fn(),
  },
  createWorktree: vi.fn(),
  getByNumber: vi.fn(),
  getDatabase: vi.fn(() => {
    throw new Error('Database not initialized');
  }),
}));

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('electron-log/main', () => ({
  default: { scope: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));
vi.mock('../../utils/logger', () => ({
  logger: new Proxy({}, { get: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }),
}));
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: mocks.spawn,
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (name: string, fn: any) => mocks.handlers.set(name, fn),
  safeOn: (name: string, fn: any) => mocks.handlers.set(name, fn),
}));
vi.mock('../../services/GitStatusService', () => ({
  GitStatusService: class {
    detectSourceRemote = mocks.detectSourceRemote;
  },
}));
vi.mock('../../database/initialize', () => ({ getDatabase: mocks.getDatabase }));
vi.mock('../../utils/store', () => ({
  getEffectiveGhAccount: vi.fn(),
  getPrReviewDefaultGhAccount: vi.fn(),
  setPrReviewDefaultGhAccount: vi.fn(),
  getPrReviewGhAccountOverride: vi.fn(),
  savePrReviewGhAccountOverride: vi.fn(),
  getSourceHostOverride: mocks.getSourceHostOverride,
  setSourceHostOverride: mocks.setSourceHostOverride,
}));
vi.mock('../../services/gitClient', () => ({
  createGit: vi.fn(() => ({ branchLocal: async () => ({ all: [] }), fetch: vi.fn() })),
}));
vi.mock('../../services/GitWorktreeService', () => ({
  GitWorktreeService: class {
    createWorktree = mocks.createWorktree;
  },
}));
vi.mock('../../services/WorktreeStore', () => ({ createWorktreeStore: vi.fn(() => mocks.worktreeStore) }));
vi.mock('../../services/GitOperationLock', () => ({
  gitOperationLock: { withLock: async (_p: string, _n: string, fn: () => unknown) => fn() },
}));
vi.mock('../../file/GitRefWatcher', () => ({
  gitRefWatcher: { start: vi.fn(() => Promise.resolve()) },
}));
vi.mock('../../services/GithubServices', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/GithubServices')>()),
  getGithubPullRequestsStore: () => ({ getByNumber: mocks.getByNumber }),
}));
vi.mock('../../services/PrTrackerLifecycle', () => ({ applyPrMergeToTrackers: vi.fn() }));
vi.mock('../../services/GithubPrOverlayService', () => ({ getGithubPrOverlayService: vi.fn() }));
vi.mock('../../services/prReviewSessionRecovery', () => ({ findPrReviewSessionIds: vi.fn() }));
vi.mock('../../services/GithubIssueAdoptionService', () => ({ getGithubIssueAdoptionService: vi.fn() }));
vi.mock('../../services/GithubIssueOverlayService', () => ({ getGithubIssueOverlayService: vi.fn() }));

import { registerPullRequestHandlers } from '../PullRequestHandlers';
import { registerGithubIssueHandlers } from '../GithubIssueHandlers';
import { ghCliDetector } from '../../services/GhCliDetector';
import { glabCliDetector } from '../../services/GlabCliDetector';
import { getProviderRegistry } from '../../services/GithubServices';
import { GlabApiError } from '../../services/glabApiHelpers';

/** A child that writes `stdout`, then exits with `code` and closes on the next tick. */
function fakeChild(code: number, stdout = '') {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
  child.stdout = Object.assign(new EventEmitter(), { resume: vi.fn(), setEncoding: vi.fn() });
  child.stderr = Object.assign(new EventEmitter(), { resume: vi.fn() });
  setImmediate(() => {
    if (stdout) child.stdout.emit('data', stdout);
    child.emit('exit', code);
    child.emit('close', code);
  });
  return child;
}

function invoke(channel: string, ...args: unknown[]) {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`No handler registered for ${channel}`);
  return handler({}, ...args);
}

describe('PullRequestHandlers source-host routing', () => {
  beforeAll(() => {
    registerPullRequestHandlers();
    registerGithubIssueHandlers();
  });

  beforeEach(() => {
    mocks.spawn.mockReset().mockImplementation(() => fakeChild(0));
    mocks.detectSourceRemote.mockReset().mockResolvedValue({ host: 'git.corp', path: 'team/app' });
    mocks.getSourceHostOverride.mockReset().mockReturnValue(undefined);
    mocks.setSourceHostOverride.mockReset();
    mocks.getDatabase.mockClear();
    getProviderRegistry().clearProbeCache();
    vi.restoreAllMocks();
  });

  it('pr:detect-remote returns unresolved for an unknown host without spawning anything or touching the database', async () => {
    const res = await invoke('pr:detect-remote', '/ws');
    expect(res).toEqual({ success: true, data: { status: 'unresolved', host: 'git.corp', path: 'team/app' } });
    expect(mocks.spawn).toHaveBeenCalledTimes(0);
    expect(mocks.getDatabase).not.toHaveBeenCalled();
  });

  it('pr:detect-remote resolves github.com without spawning', async () => {
    mocks.detectSourceRemote.mockResolvedValue({ host: 'github.com', path: 'o/r' });
    const res = await invoke('pr:detect-remote', '/ws');
    expect(res.data).toEqual({ status: 'resolved', repo: { provider: 'github', host: 'github.com', path: 'o/r' } });
    expect(mocks.spawn).toHaveBeenCalledTimes(0);
  });

  it('source-host:resolve with probe: true probes the host and resolves it', async () => {
    const res = await invoke('source-host:resolve', '/ws', { probe: true });
    expect(res).toEqual({
      success: true,
      data: { status: 'resolved', repo: { provider: 'github', host: 'git.corp', path: 'team/app' } },
    });
    expect(mocks.spawn).toHaveBeenCalledWith(
      expect.any(String),
      ['auth', 'status', '--hostname', 'git.corp'],
      expect.any(Object),
    );
  });

  it('source-host:resolve with refresh: true re-probes a host whose failed probe is cached', async () => {
    mocks.spawn.mockImplementation(() => fakeChild(1));
    const first = await invoke('source-host:resolve', '/ws', { probe: true });
    expect(first.data).toEqual({ status: 'unresolved', host: 'git.corp', path: 'team/app' });
    const spawnsAfterFirst = mocks.spawn.mock.calls.length;
    expect(spawnsAfterFirst).toBeGreaterThan(0);

    mocks.spawn.mockImplementation(() => fakeChild(0));
    const cached = await invoke('source-host:resolve', '/ws', { probe: true });
    expect(cached.data).toEqual({ status: 'unresolved', host: 'git.corp', path: 'team/app' });
    expect(mocks.spawn.mock.calls.length).toBe(spawnsAfterFirst);

    const refreshed = await invoke('source-host:resolve', '/ws', { probe: true, refresh: true });
    expect(refreshed.data).toEqual({
      status: 'resolved',
      repo: { provider: 'github', host: 'git.corp', path: 'team/app' },
    });
  });

  it('resolves an SSH alias of github.com through ssh -G only when probing, with no gh probe', async () => {
    mocks.detectSourceRemote.mockResolvedValue({ host: 'github-work', path: 'org/repo' });
    mocks.spawn.mockImplementation((command: string) =>
      command === 'ssh' ? fakeChild(0, 'user git\nhostname github.com\nport 22\n') : fakeChild(1),
    );

    expect((await invoke('pr:detect-remote', '/ws')).data).toEqual({
      status: 'unresolved',
      host: 'github-work',
      path: 'org/repo',
    });
    expect(mocks.spawn).not.toHaveBeenCalled();

    const res = await invoke('source-host:resolve', '/ws', { probe: true });
    expect(res.data).toEqual({ status: 'resolved', repo: { provider: 'github', host: 'github.com', path: 'org/repo' } });
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(mocks.spawn).toHaveBeenCalledWith('ssh', ['-G', 'github-work'], expect.objectContaining({ shell: false }));
  });

  it('resolves an ssh.github.com remote without spawning', async () => {
    mocks.detectSourceRemote.mockResolvedValue({ host: 'ssh.github.com', path: 'o/r' });
    const res = await invoke('pr:detect-remote', '/ws');
    expect(res.data).toEqual({ status: 'resolved', repo: { provider: 'github', host: 'github.com', path: 'o/r' } });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('source-host:resolve with probe: false does not spawn', async () => {
    const res = await invoke('source-host:resolve', '/ws', { probe: false });
    expect(res.data).toEqual({ status: 'unresolved', host: 'git.corp', path: 'team/app' });
    expect(mocks.spawn).toHaveBeenCalledTimes(0);
  });

  it('source-host:set-override validates and writes, and get-override reads it back', async () => {
    expect(await invoke('source-host:set-override', '/ws', { provider: 'gitlab', apiHost: 'gl.corp' })).toEqual({
      success: true,
      data: { ok: true },
    });
    expect(mocks.setSourceHostOverride).toHaveBeenCalledWith('/ws', { provider: 'gitlab', apiHost: 'gl.corp' });

    const rejected = await invoke('source-host:set-override', '/ws', { provider: 'github', apiHost: '-x' });
    expect(rejected.success).toBe(false);
    expect(mocks.setSourceHostOverride).toHaveBeenCalledTimes(1);

    mocks.getSourceHostOverride.mockReturnValue({ provider: 'none' });
    expect(await invoke('source-host:get-override', '/ws')).toEqual({ success: true, data: { provider: 'none' } });
  });

  it('rejects a repo whose host starts with - before any provider or process is reached', async () => {
    const res = await invoke('pr:list', '/ws', { provider: 'github', host: '-oProxyCommand=x', path: 'o/r' });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/Invalid source-host repo/);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.getDatabase).not.toHaveBeenCalled();
  });

  it('rejects the old remote-string payload', async () => {
    const res = await invoke('pr:get', '/ws', 'owner/repo', 1);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/Invalid source-host repo/);
  });

  it('pr:cli-status for gitlab returns the glab detector status for that host', async () => {
    const status = { installed: true, version: '1.97.0', authed: true, host: 'gl.corp', user: 'synthuser' };
    const getStatus = vi.spyOn(glabCliDetector, 'getStatus').mockResolvedValue(status);
    const res = await invoke('pr:cli-status', 'gitlab', 'gl.corp');
    expect(getStatus).toHaveBeenCalledWith('gl.corp');
    expect(res).toEqual({ success: true, data: status });
  });

  it('pr:cli-refresh-status clears the glab cache for the host before re-probing', async () => {
    const status = { installed: true, version: '1.97.0', authed: false, host: 'gl.corp' };
    const clear = vi.spyOn(glabCliDetector, 'clearCache');
    vi.spyOn(glabCliDetector, 'getStatus').mockResolvedValue(status);
    const ghClear = vi.spyOn(ghCliDetector, 'clearCache');
    const res = await invoke('pr:cli-refresh-status', 'gitlab', 'gl.corp');
    expect(clear).toHaveBeenCalledWith('gl.corp');
    expect(ghClear).not.toHaveBeenCalled();
    expect(res).toEqual({ success: true, data: status });
  });

  it('pr:cli-refresh-status for github clears the gh cache and rejects an invalid host', async () => {
    const status = { installed: true, authed: true, host: 'github.com' };
    const ghClear = vi.spyOn(ghCliDetector, 'clearCache');
    vi.spyOn(ghCliDetector, 'getStatus').mockResolvedValue(status);
    expect(await invoke('pr:cli-refresh-status', 'github', 'github.com')).toEqual({ success: true, data: status });
    expect(ghClear).toHaveBeenCalledTimes(1);
    expect((await invoke('pr:cli-refresh-status', 'gitlab', '-x')).success).toBe(false);
  });

  it('pr:cli-status for a GitHub Enterprise host reports auth for that host', async () => {
    vi.spyOn(ghCliDetector, 'getStatus').mockResolvedValue({
      installed: true,
      version: '2.60.0',
      authed: true,
      host: 'github.com',
      user: 'octocat',
    });
    const authedForHost = vi.spyOn(ghCliDetector, 'isAuthedForHost').mockResolvedValue(false);
    const res = await invoke('pr:cli-status', 'github', 'ghe.corp');
    expect(authedForHost).toHaveBeenCalledWith('ghe.corp');
    expect(res).toEqual({
      success: true,
      data: { installed: true, version: '2.60.0', authed: false, host: 'ghe.corp' },
    });
  });

  it('pr:gh-status delegates to the github.com cli status', async () => {
    const status = { installed: true, authed: true, host: 'github.com', user: 'octocat' };
    vi.spyOn(ghCliDetector, 'getStatus').mockResolvedValue(status);
    const authedForHost = vi.spyOn(ghCliDetector, 'isAuthedForHost');
    expect(await invoke('pr:gh-status')).toEqual({ success: true, data: status });
    expect(authedForHost).not.toHaveBeenCalled();
  });

  it('pr:open-worktree links and finds the worktree by repo.path for a gitlab repo, not the cache key', async () => {
    const repo = { provider: 'gitlab', host: 'gitlab.com', path: 'group/sub/app' };
    mocks.getDatabase.mockReturnValue({} as never);
    mocks.worktreeStore.findByPullRequest.mockResolvedValue(undefined);
    mocks.worktreeStore.get.mockResolvedValue(undefined);
    mocks.createWorktree.mockResolvedValue({ id: 'wt1', path: '/tmp/wt1' });
    mocks.getByNumber.mockResolvedValue(null);
    vi.spyOn(getProviderRegistry(), 'getProvider').mockReturnValue({
      fetchChangeRefspec: () => 'refspec',
    } as never);

    await invoke('pr:open-worktree', '/workspace', repo, 4);

    expect(mocks.worktreeStore.findByPullRequest).toHaveBeenCalledWith('/workspace', 'group/sub/app', 4);
    expect(mocks.worktreeStore.linkPullRequest).toHaveBeenCalledWith(
      'wt1',
      expect.objectContaining({ prNumber: 4, prRemote: 'group/sub/app' }),
    );
    expect(mocks.getByNumber).toHaveBeenCalledWith('/workspace', 'gitlab:gitlab.com:group/sub/app', 4);
  });

  it('registers a GitLab provider without throwing', () => {
    mocks.getDatabase.mockReturnValue({} as never);
    const provider = getProviderRegistry().getProvider('gitlab');
    expect(provider.id).toBe('gitlab');
    expect(getProviderRegistry().getProvider('gitlab')).toBe(provider);
  });

  it('pr:list for a gitlab repo spawns glab and maps a missing binary to the install message', async () => {
    mocks.getDatabase.mockReturnValue({} as never);
    mocks.spawn.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => child.emit('error', new Error('spawn glab ENOENT')));
      return child;
    });
    const repo = { provider: 'gitlab', host: 'gl.corp', path: 'team/app' };
    const res = await invoke('pr:list', 'ws1', repo);
    expect(mocks.spawn).toHaveBeenCalledWith(
      expect.stringMatching(/glab$/),
      expect.arrayContaining(['api', '--hostname', 'gl.corp']),
      expect.any(Object),
    );
    expect(res).toEqual({
      success: false,
      error: 'glab is not installed. Install it from https://gitlab.com/gitlab-org/cli#installation.',
    });
  });

  it('pr:open-worktree maps a glab failure through the source-host mapper', async () => {
    const repo = { provider: 'gitlab', host: 'gl.corp', path: 'team/app' };
    mocks.getDatabase.mockReturnValue({} as never);
    mocks.worktreeStore.findByPullRequest.mockRejectedValue(
      new GlabApiError('glab api failed', { stderr: '(HTTP 401)', exitCode: 1, hostname: 'gl.corp' }),
    );
    vi.spyOn(getProviderRegistry(), 'getProvider').mockReturnValue({ fetchChangeRefspec: () => 'r' } as never);
    const res = await invoke('pr:open-worktree', '/workspace', repo, 4);
    expect(res.error).toBe('glab is not logged in to gl.corp. Run `glab auth login --hostname gl.corp`.');
  });
  it.each([
    ['pr:merge', ['ws1', { provider: 'gitlab', host: 'gl.corp', path: 'team/app' }, 4, 'merge']],
    ['pr:approve', ['ws1', { provider: 'gitlab', host: 'gl.corp', path: 'team/app' }, 4]],
    ['pr:comment', ['ws1', { provider: 'gitlab', host: 'gl.corp', path: 'team/app' }, 4, 'hi']],
  ])('%s maps a glab 401 to a permission message, not a login prompt', async (channel, args) => {
    const refused = new GlabApiError('glab api failed', { stderr: '(HTTP 401)', exitCode: 1, hostname: 'gl.corp' });
    vi.spyOn(getProviderRegistry(), 'getProvider').mockReturnValue({
      mergePullRequest: vi.fn().mockRejectedValue(refused),
      approvePullRequest: vi.fn().mockRejectedValue(refused),
      commentOnPullRequest: vi.fn().mockRejectedValue(refused),
    } as never);
    const res = await invoke(channel, ...args);
    expect(res.error).toBe(
      'GitLab refused this action: your account may not have permission on team/app ' +
        '(check `glab auth status --hostname gl.corp`).',
    );
  });

  it('pr:get keeps the login message for a glab 401', async () => {
    const refused = new GlabApiError('glab api failed', { stderr: '(HTTP 401)', exitCode: 1, hostname: 'gl.corp' });
    vi.spyOn(getProviderRegistry(), 'getProvider').mockReturnValue({
      getPullRequest: vi.fn().mockRejectedValue(refused),
    } as never);
    const res = await invoke('pr:get', 'ws1', { provider: 'gitlab', host: 'gl.corp', path: 'team/app' }, 4);
    expect(res.error).toBe('glab is not logged in to gl.corp. Run `glab auth login --hostname gl.corp`.');
  });

  it.each([
    ['issue:comment', 'commentOnIssue', ['/ws', { provider: 'gitlab', host: 'gl.corp', path: 'team/app' }, 4, 'hi']],
    ['issue:set-state', 'setIssueState', ['/ws', { provider: 'gitlab', host: 'gl.corp', path: 'team/app' }, 4, 'closed']],
  ])('%s maps a glab 401 to a permission message', async (channel, method, args) => {
    const refused = new GlabApiError('glab api failed', { stderr: '(HTTP 401)', exitCode: 1, hostname: 'gl.corp' });
    vi.spyOn(getProviderRegistry(), 'getProvider').mockReturnValue({
      [method as string]: vi.fn().mockRejectedValue(refused),
    } as never);
    const res = await invoke(channel, ...(args as unknown[]));
    expect(res.error).toBe(
      'GitLab refused this action: your account may not have permission on team/app ' +
        '(check `glab auth status --hostname gl.corp`).',
    );
  });
  it('pr:permissions for gitlab uses the MR user.can_merge over project push access', async () => {
    const repo = { provider: 'gitlab', host: 'gl.corp', path: 'team/app' };
    mocks.getByNumber.mockResolvedValue({
      state: 'open',
      isDraft: false,
      authorLogin: 'a',
      mergeable: 'mergeable',
      raw: { detailed_merge_status: 'mergeable', user: { can_merge: false } },
    });
    vi.spyOn(getProviderRegistry(), 'getProvider').mockReturnValue({
      getRepoCapabilities: vi.fn().mockResolvedValue({
        viewerLogin: 'me',
        permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
        allowSquashMerge: true,
        allowMergeCommit: true,
        allowRebaseMerge: false,
        deleteBranchOnMerge: false,
      }),
    } as never);
    const res = await invoke('pr:permissions', 'ws1', repo, 4);
    expect(res.success).toBe(true);
    expect(res.data.canMerge).toBe(false);
  });
});
