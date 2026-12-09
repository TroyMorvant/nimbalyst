// @vitest-environment node

import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock('child_process', () => ({ spawn: spawnMock }));
vi.mock('electron-log/main', () => ({
  default: { scope: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));

import type { RepoRef } from '../../../shared/sourceHost';
import {
  GH_WORKFLOW_SCOPE_REFRESH_COMMAND,
  GhApiService,
  buildApiArgs,
  getGhApiEndpoint,
  getWorkflowScopeRecoveryMessage,
} from '../GhApiService';

function childReturning(stdout: string, exitCode = 0) {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  queueMicrotask(() => {
    child.stdout.emit('data', stdout);
    child.emit('close', exitCode);
  });
  return child;
}

const GITHUB_REPO: RepoRef = { provider: 'github', host: 'github.com', path: 'o/r' };
const GHE_REPO: RepoRef = { provider: 'github', host: 'ghe.corp', path: 'o/r' };

describe('GhApiService host routing', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it('builds gh api args that name the host', () => {
    expect(buildApiArgs('repos/o/r', { hostname: 'ghe.corp' }).slice(0, 4)).toEqual([
      'api',
      '--hostname',
      'ghe.corp',
      'repos/o/r',
    ]);
  });

  it('skips the --hostname value when locating the endpoint', () => {
    expect(getGhApiEndpoint(['api', '--hostname', 'ghe.corp', '-X', 'POST', 'repos/o/r/issues'])).toBe(
      'repos/o/r/issues',
    );
  });

  it.each([
    ['github.com', GITHUB_REPO],
    ['ghe.corp', GHE_REPO],
  ])('passes --hostname %s to every gh api spawn', async (host, repo) => {
    spawnMock.mockImplementation(() => childReturning('[]'));
    const replaceFiles = vi.fn();
    const service = new GhApiService({ replaceFiles } as never);

    await service.getPullRequestFiles('/workspace', repo, 7);

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect((spawnMock.mock.calls[0][1] as string[]).slice(0, 3)).toEqual(['api', '--hostname', host]);
  });

  it('routes mutations and GraphQL calls by host', async () => {
    spawnMock.mockImplementation(() => childReturning('{}'));
    const service = new GhApiService({} as never);

    await service.approvePullRequest('/workspace', GHE_REPO, 7);
    await service.getReviewThreads('/workspace', GHE_REPO, 7);

    for (const [, args] of spawnMock.mock.calls) {
      expect((args as string[]).slice(0, 3)).toEqual(['api', '--hostname', 'ghe.corp']);
    }
    expect(spawnMock.mock.calls[1][1]).toEqual(expect.arrayContaining(['owner=o', 'name=r']));
  });

  it('keeps github.com PR ids unchanged and prefixes other hosts', async () => {
    spawnMock.mockImplementation(() => childReturning('[]'));
    const replaceFiles = vi.fn();
    const service = new GhApiService({ replaceFiles } as never);

    await service.getPullRequestFiles('/workspace', GITHUB_REPO, 7);
    await service.getPullRequestFiles('/workspace', GHE_REPO, 7);

    expect(replaceFiles.mock.calls.map(([prId]) => prId)).toEqual(['pr_o_r_7', 'pr_github_ghe.corp_o_r_7']);
  });

  it('resolves a pinned account token per host', async () => {
    spawnMock.mockImplementation((_command: string, args: string[]) =>
      childReturning(args[0] === 'auth' ? `token-${args[args.length - 1]}` : '[]'),
    );
    const service = new GhApiService({ replaceFiles: vi.fn() } as never, () => 'alice-host-routing');

    await service.getPullRequestFiles('/workspace', GHE_REPO, 7);
    await service.getPullRequestFiles('/workspace', GITHUB_REPO, 7);

    const authCalls = spawnMock.mock.calls.filter(([, args]) => (args as string[])[0] === 'auth');
    expect(authCalls.map(([, args]) => args)).toEqual([
      ['auth', 'token', '--user', 'alice-host-routing', '--hostname', 'ghe.corp'],
      ['auth', 'token', '--user', 'alice-host-routing', '--hostname', 'github.com'],
    ]);
    const apiEnvs = spawnMock.mock.calls
      .filter(([, args]) => (args as string[])[0] === 'api')
      .map(([, , options]) => (options as { env: NodeJS.ProcessEnv }).env.GH_TOKEN);
    expect(apiEnvs).toEqual(['token-ghe.corp', 'token-github.com']);
  });

  it('builds the GitHub fetch refspec for a pull request head', () => {
    const service = new GhApiService({} as never);
    expect(service.id).toBe('github');
    expect(service.fetchChangeRefspec(12, 'pr-12')).toBe('pull/12/head:pr-12');
  });
});


describe('getGhApiEndpoint', () => {
  it('returns a read endpoint in the usual position', () => {
    expect(getGhApiEndpoint(['api', 'repos/nimbalyst/nimbalyst'])).toBe(
      'repos/nimbalyst/nimbalyst',
    );
  });

  it('skips mutation method flags before the endpoint', () => {
    expect(
      getGhApiEndpoint([
        'api',
        '-X',
        'PUT',
        'repos/nimbalyst/nimbalyst/pulls/792/merge',
        '-f',
        'merge_method=squash',
      ]),
    ).toBe('repos/nimbalyst/nimbalyst/pulls/792/merge');
  });
});

describe('getWorkflowScopeRecoveryMessage', () => {
  it('turns the workflow OAuth failure into actionable guidance', () => {
    const stderr =
      'gh: refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope (HTTP 403)';
    const message = getWorkflowScopeRecoveryMessage(stderr);

    expect(message).toContain('PR changes a workflow file');
    expect(message).toContain(GH_WORKFLOW_SCOPE_REFRESH_COMMAND);
  });

  it('names the repo host in the recovery command, leaving github.com output unchanged', () => {
    const stderr =
      'gh: refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope (HTTP 403)';

    expect(getWorkflowScopeRecoveryMessage(stderr, 'ghe.corp')).toContain('Run: gh auth refresh -h ghe.corp -s workflow');
    expect(getWorkflowScopeRecoveryMessage(stderr, 'ghe.corp')).not.toContain('github.com');
    expect(getWorkflowScopeRecoveryMessage(stderr, 'github.com')).toBe(getWorkflowScopeRecoveryMessage(stderr));
    expect(getWorkflowScopeRecoveryMessage(stderr)).toContain(GH_WORKFLOW_SCOPE_REFRESH_COMMAND);
  });

  it('ignores unrelated GitHub failures', () => {
    expect(
      getWorkflowScopeRecoveryMessage('gh: Pull Request is not mergeable (HTTP 405)'),
    ).toBeNull();
  });
});
