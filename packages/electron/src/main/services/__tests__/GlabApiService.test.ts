// @vitest-environment node

import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock('child_process', () => ({ spawn: spawnMock }));
vi.mock('electron-log/main', () => ({
  default: { scope: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));

import type { RepoRef } from '../../../shared/sourceHost';
import { GlabApiService } from '../GlabApiService';

function childReturning(stdout: string, exitCode = 0, stderr = '') {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  queueMicrotask(() => {
    child.stdout.emit('data', stdout);
    if (stderr) child.stderr.emit('data', stderr);
    child.emit('close', exitCode);
  });
  return child;
}

type Route = { stdout: string; exitCode?: number; stderr?: string };

/** Route each spawn by its endpoint (the last glab arg); the first matching prefix wins. */
function routeSpawns(routes: Array<[string, Route]>) {
  spawnMock.mockImplementation((_cmd: string, args: string[]) => {
    const endpoint = args[args.length - 1];
    const hit = routes.find(([prefix]) => endpoint.startsWith(prefix));
    if (!hit) throw new Error(`unrouted glab endpoint ${endpoint}`);
    return childReturning(hit[1].stdout, hit[1].exitCode ?? 0, hit[1].stderr ?? '');
  });
}

function endpoints(): string[] {
  return spawnMock.mock.calls.map(([, args]) => (args as string[])[(args as string[]).length - 1]);
}

const REPO: RepoRef = { provider: 'gitlab', host: 'gitlab.example', path: 'grp/proj' };
const P = 'projects/grp%2Fproj';

function mrJson(iid: number, state: string, extra: Record<string, unknown> = {}) {
  return {
    iid,
    title: `MR ${iid}`,
    description: null,
    state,
    draft: false,
    author: { username: 'alice', avatar_url: null },
    source_branch: `b${iid}`,
    target_branch: 'main',
    sha: `sha${iid}`,
    has_conflicts: false,
    detailed_merge_status: 'mergeable',
    user_notes_count: 0,
    reviewers: [],
    labels: [],
    web_url: `https://gitlab.example/grp/proj/-/merge_requests/${iid}`,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
    ...extra,
  };
}

const ndjson = (items: unknown[]) => items.map((i) => JSON.stringify(i)).join('\n') + '\n';

function makeStore() {
  return {
    upsertList: vi.fn(async () => {}),
    upsertOne: vi.fn(async () => {}),
    getByNumber: vi.fn(async () => null),
    replaceFiles: vi.fn(async () => {}),
    replaceCommits: vi.fn(async () => {}),
    replaceChecks: vi.fn(async () => {}),
  };
}

describe('GlabApiService', () => {
  let now: number;
  let store: ReturnType<typeof makeStore>;
  let service: GlabApiService;

  beforeEach(() => {
    spawnMock.mockReset();
    now = 1_000_000;
    store = makeStore();
    service = new GlabApiService(store as never, {} as never, { now: () => now });
  });

  it('uses the GitLab merge request refspec', () => {
    expect(service.id).toBe('gitlab');
    expect(service.fetchChangeRefspec(7, 'review/7')).toBe('merge-requests/7/head:review/7');
  });

  it('lists every row across ndjson pages once and upserts them under the storage key', async () => {
    // glab --paginate --output ndjson prints one object per line across all pages.
    routeSpawns([[`${P}/merge_requests?`, { stdout: ndjson([mrJson(1, 'opened'), mrJson(2, 'opened')]) + ndjson([mrJson(3, 'opened')]) }]]);

    const rows = await service.listPullRequests('ws', REPO, { state: 'open' });

    expect(rows.map((r) => r.number)).toEqual([1, 2, 3]);
    expect(rows[0].remote).toBe('grp/proj');
    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args.slice(0, 6)).toEqual(['api', '--hostname', 'gitlab.example', '--paginate', '--output', 'ndjson']);
    expect(endpoints()[0]).toContain('state=opened');
    expect(endpoints()[0]).toContain('order_by=updated_at');
    expect(endpoints()[0]).toContain('per_page=100');
    expect(store.upsertList).toHaveBeenCalledTimes(1);
    const stored = (store.upsertList.mock.calls[0] as unknown as [Array<{ number: number; remote: string }>])[0];
    expect(stored.map((r) => r.number)).toEqual([1, 2, 3]);
    expect(stored.every((r) => r.remote === 'gitlab:gitlab.example:grp/proj')).toBe(true);
  });

  it('keeps closed and merged rows for the closed filter', async () => {
    routeSpawns([[`${P}/merge_requests?`, { stdout: ndjson([mrJson(1, 'opened'), mrJson(2, 'closed'), mrJson(3, 'merged'), mrJson(4, 'locked')]) }]]);

    const rows = await service.listPullRequests('ws', REPO, { state: 'closed' });

    expect(endpoints()[0]).toContain('state=all');
    expect(rows.map((r) => r.number)).toEqual([2, 3, 4]);
  });

  it('asks for the viewer as reviewer on open MRs for awaitingMyReview', async () => {
    routeSpawns([
      ['user', { stdout: JSON.stringify({ username: 'me' }) }],
      [`${P}/merge_requests?`, { stdout: ndjson([mrJson(1, 'opened')]) }],
    ]);

    await service.listPullRequests('ws', REPO, { state: 'all', awaitingMyReview: true });

    const list = endpoints().find((e) => e.startsWith(`${P}/merge_requests?`))!;
    expect(list).toContain('reviewer_username=me');
    expect(list).toContain('state=opened');
  });

  it('serves a second detail call within 30 s from cache and bypasses it with noCache', async () => {
    routeSpawns([[`${P}/merge_requests/5`, { stdout: JSON.stringify(mrJson(5, 'opened', { changes_count: '2' })) }]]);

    const first = await service.getPullRequest('ws', REPO, 5);
    now += 29_000;
    await service.getPullRequest('ws', REPO, 5);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(first.changedFiles).toBe(2);
    expect(store.upsertOne).toHaveBeenCalledWith(expect.objectContaining({ remote: 'gitlab:gitlab.example:grp/proj' }));

    await service.getPullRequest('ws', REPO, 5, { noCache: true });
    expect(spawnMock).toHaveBeenCalledTimes(2);

    now += 31_000;
    await service.getPullRequest('ws', REPO, 5);
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });

  it('returns no checks without a head pipeline and never asks for jobs', async () => {
    routeSpawns([[`${P}/merge_requests/5`, { stdout: JSON.stringify(mrJson(5, 'opened', { head_pipeline: null })) }]]);

    await expect(service.getPullRequestChecks('ws', REPO, 5)).resolves.toEqual([]);
    expect(endpoints().some((e) => e.includes('/jobs'))).toBe(false);
  });

  it('maps head pipeline jobs and reuses the MR fetched by getPullRequest', async () => {
    routeSpawns([
      [`${P}/merge_requests/5`, { stdout: JSON.stringify(mrJson(5, 'opened', { head_pipeline: { id: 77, status: 'running' } })) }],
      [`${P}/pipelines/77/jobs`, { stdout: ndjson([{ id: 1, name: 'unit', stage: 'test', status: 'running', web_url: null }]) }],
    ]);

    await service.getPullRequest('ws', REPO, 5);
    const checks = await service.getPullRequestChecks('ws', REPO, 5);

    expect(checks).toEqual([expect.objectContaining({ checkName: 'test: unit', status: 'in_progress' })]);
    expect(endpoints().filter((e) => e.startsWith(`${P}/merge_requests/5`))).toHaveLength(1);
    expect(store.replaceChecks).toHaveBeenCalledWith('pr_gitlab_gitlab.example_grp_proj_5', checks);
  });

  it('returns an empty string for a file missing at the ref', async () => {
    routeSpawns([[`${P}/repository/files/`, { stdout: '{"message":"404 File Not Found"}', exitCode: 1, stderr: 'glab: 404 File Not Found (HTTP 404)' }]]);

    await expect(service.getFileContents('ws', REPO, 'feat/x', 'src/a b.ts')).resolves.toBe('');
    expect(endpoints()[0]).toBe(`${P}/repository/files/src%2Fa%20b.ts/raw?ref=feat%2Fx`);
  });

  it('returns the raw file body', async () => {
    routeSpawns([[`${P}/repository/files/`, { stdout: 'line1\nline2\n' }]]);
    await expect(service.getFileContents('ws', REPO, 'main', 'a.ts')).resolves.toBe('line1\nline2\n');
  });

  it('rethrows non-404 errors from file contents', async () => {
    routeSpawns([[`${P}/repository/files/`, { stdout: '{"message":"500 Internal"}', exitCode: 1, stderr: 'glab: 500 (HTTP 500)' }]]);
    await expect(service.getFileContents('ws', REPO, 'main', 'a.ts')).rejects.toMatchObject({ status: 500 });
  });

  it('derives developer capabilities from project access level 30', async () => {
    routeSpawns([
      [P, { stdout: JSON.stringify({ visibility: 'private', squash_option: 'default_off', remove_source_branch_after_merge: true, permissions: { project_access: { access_level: 30 }, group_access: { access_level: 20 } } }) }],
      ['user', { stdout: JSON.stringify({ username: 'me' }) }],
    ]);

    await expect(service.getRepoCapabilities('ws', REPO)).resolves.toEqual({
      viewerLogin: 'me',
      permissions: { pull: true, triage: true, push: true, maintain: false, admin: false },
      allowMergeCommit: true,
      allowSquashMerge: true,
      allowRebaseMerge: false,
      deleteBranchOnMerge: true,
    });
  });

  it('gives a non-member read-only access to a public project', async () => {
    routeSpawns([
      [P, { stdout: JSON.stringify({ visibility: 'public', squash_option: 'never', permissions: { project_access: null, group_access: null } }) }],
      ['user', { stdout: JSON.stringify({ username: 'me' }) }],
    ]);

    const caps = await service.getRepoCapabilities('ws', REPO);
    expect(caps.permissions).toEqual({ pull: true, triage: false, push: false, maintain: false, admin: false });
    expect(caps.allowSquashMerge).toBe(false);
    expect(caps.deleteBranchOnMerge).toBe(false);
  });

  it('caches the viewer login per host', async () => {
    routeSpawns([['user', { stdout: JSON.stringify({ username: 'me' }) }]]);
    await service.getViewerLogin('ws', REPO);
    now += 10 * 60_000;
    await expect(service.getViewerLogin('ws', REPO)).resolves.toBe('me');
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('builds the conversation from user notes and approvals in time order', async () => {
    routeSpawns([
      [`${P}/merge_requests/5/notes`, { stdout: ndjson([
        { id: 1, body: 'hi', author: { username: 'bob' }, created_at: '2026-01-03T00:00:00.000Z', system: false, type: null },
        { id: 2, body: 'added 1 commit', author: { username: 'bob' }, created_at: '2026-01-01T00:00:00.000Z', system: true, type: null },
        { id: 3, body: 'inline', author: { username: 'bob' }, created_at: '2026-01-01T00:00:00.000Z', system: false, type: 'DiffNote' },
      ]) }],
      [`${P}/merge_requests/5/approvals`, { stdout: JSON.stringify({ approved_by: [{ user: { id: 9, username: 'carol', avatar_url: null }, approved_at: '2026-01-02T00:00:00.000Z' }] }) }],
    ]);

    const entries = await service.getConversation('ws', REPO, 5);

    expect(endpoints()).toContain(`${P}/merge_requests/5/notes?sort=asc&order_by=created_at&per_page=100`);
    expect(entries.map((e) => [e.type, e.authorLogin, e.state])).toEqual([
      ['review', 'carol', 'APPROVED'],
      ['issue_comment', 'bob', undefined],
    ]);
  });

  it('maps diff discussions to threads against the cached MR head', async () => {
    routeSpawns([
      [`${P}/merge_requests/5/discussions`, { stdout: ndjson([
        { id: 'd1', individual_note: false, resolvable: true, resolved: false, notes: [{ id: 1, type: 'DiffNote', body: 'x', author: { username: 'bob' }, created_at: '2026-01-01T00:00:00.000Z', system: false, position: { new_path: 'a.ts', old_path: 'a.ts', new_line: 3, old_line: null, head_sha: 'old' } }] },
        { id: 'd2', individual_note: true, resolvable: false, resolved: false, notes: [{ id: 2, type: null, body: 'y', created_at: '2026-01-01T00:00:00.000Z', system: false }] },
      ]) }],
      [`${P}/merge_requests/5`, { stdout: JSON.stringify(mrJson(5, 'opened', { diff_refs: { head_sha: 'new' } })) }],
    ]);

    const result = await service.getReviewThreads('ws', REPO, 5);

    expect(result.truncated).toBe(false);
    expect(result.threads).toEqual([expect.objectContaining({ id: 'd1', isOutdated: true, path: 'a.ts', line: 3 })]);
  });

  it('enriches commits with stats from the single-commit endpoint', async () => {
    routeSpawns([
      [`${P}/merge_requests/5/commits`, { stdout: ndjson([{ id: 'c1', message: 'm', author_name: 'A', authored_date: '2026-01-01T00:00:00.000Z' }]) }],
      [`${P}/repository/commits/c1`, { stdout: JSON.stringify({ id: 'c1', stats: { additions: 4, deletions: 1, total: 5 } }) }],
    ]);

    const commits = await service.getPullRequestCommits('ws', REPO, 5);
    expect(commits).toEqual([expect.objectContaining({ sha: 'c1', additions: 4, deletions: 1 })]);
    expect(store.replaceCommits).toHaveBeenCalledWith('pr_gitlab_gitlab.example_grp_proj_5', commits);
  });

  it('stores mapped diffs as files', async () => {
    routeSpawns([[`${P}/merge_requests/5/diffs`, { stdout: ndjson([{ old_path: 'a', new_path: 'a', diff: '@@ -1 +1 @@\n-a\n+b\n' }]) }]]);
    const files = await service.getPullRequestFiles('ws', REPO, 5);
    expect(endpoints()[0]).toBe(`${P}/merge_requests/5/diffs?per_page=100`);
    expect(files).toEqual([expect.objectContaining({ path: 'a', additions: 1, deletions: 1 })]);
    expect(store.replaceFiles).toHaveBeenCalledWith('pr_gitlab_gitlab.example_grp_proj_5', files);
  });

  it('throws for issue methods that a later task implements', async () => {
    await expect(service.listIssues('/w', REPO)).rejects.toThrow('Not implemented for GitLab yet');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('encodes a nested project path in the endpoint', async () => {
    const nested: RepoRef = { provider: 'gitlab', host: 'gitlab.example', path: 'a/b/c' };
    routeSpawns([['projects/a%2Fb%2Fc/merge_requests', { stdout: ndjson([mrJson(1, 'opened')]) }]]);
    await service.listPullRequests('ws', nested);
    expect(endpoints()[0]).toContain('projects/a%2Fb%2Fc/merge_requests');
  });

  it('does not cache a body that fails to parse', async () => {
    routeSpawns([[`${P}/merge_requests/5`, { stdout: 'not json' }]]);
    await expect(service.getPullRequest('ws', REPO, 5)).rejects.toThrow();
    routeSpawns([[`${P}/merge_requests/5`, { stdout: JSON.stringify(mrJson(5, 'opened')) }]]);
    await expect(service.getPullRequest('ws', REPO, 5)).resolves.toBeDefined();
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  describe('mutations', () => {
    const methodOf = (args: string[]) => args[args.indexOf('-X') + 1];
    const calls = () => spawnMock.mock.calls.map(([, args]) => args as string[]);

    it('refuses rebase merges without spawning', async () => {
      await expect(service.mergePullRequest('ws', REPO, 5, 'rebase')).rejects.toThrow(
        'Rebase merge is not available for GitLab merge requests',
      );
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it('squash merges with squash=true and a squash commit message', async () => {
      routeSpawns([[`${P}/merge_requests/5/merge`, { stdout: JSON.stringify({ state: 'merged', squash_commit_sha: 'sq1', merge_commit_sha: null }) }]]);
      const result = await service.mergePullRequest('ws', REPO, 5, 'squash', { commitTitle: 'T', commitMessage: 'M' });
      const args = calls()[0];
      expect(methodOf(args)).toBe('PUT');
      expect(args).toContain('squash=true');
      expect(args[args.indexOf('squash=true') - 1]).toBe('-F');
      expect(args).toContain('squash_commit_message=T\n\nM');
      expect(args.some((a) => a.startsWith('merge_commit_message='))).toBe(false);
      expect(result).toEqual({ merged: true, sha: 'sq1' });
    });

    it('merge sends merge_commit_message only when provided', async () => {
      routeSpawns([[`${P}/merge_requests/5/merge`, { stdout: JSON.stringify({ state: 'merged', merge_commit_sha: 'mc1' }) }]]);
      await service.mergePullRequest('ws', REPO, 5, 'merge');
      expect(calls()[0]).toContain('squash=false');
      expect(calls()[0].some((a) => a.includes('commit_message'))).toBe(false);
    });

    it('reports a pending merge when the pipeline must succeed first', async () => {
      routeSpawns([[`${P}/merge_requests/5/merge`, { stdout: JSON.stringify({ state: 'opened', merge_when_pipeline_succeeds: true }) }]]);
      await expect(service.mergePullRequest('ws', REPO, 5, 'merge')).resolves.toEqual({
        merged: false,
        sha: null,
        message: 'Merge will happen when the pipeline succeeds',
      });
    });

    it('surfaces GitLab message text for a 405 merge refusal', async () => {
      routeSpawns([[`${P}/merge_requests/5/merge`, {
        stdout: JSON.stringify({ message: '405 Method Not Allowed' }),
        stderr: 'PUT https://gitlab.example/api/v4/x: 405 (HTTP 405)',
        exitCode: 1,
      }]]);
      await expect(service.mergePullRequest('ws', REPO, 5, 'merge')).rejects.toThrow('405 Method Not Allowed');
    });

    it('approve with a body approves then posts a note', async () => {
      routeSpawns([[`${P}/merge_requests/5/`, { stdout: '{}' }]]);
      await service.approvePullRequest('ws', REPO, 5, 'LGTM');
      expect(endpoints()).toEqual([`${P}/merge_requests/5/approve`, `${P}/merge_requests/5/notes`]);
      expect(calls()[1]).toContain('body=LGTM');
      expect(methodOf(calls()[1])).toBe('POST');
    });

    it('approve without a body makes one call', async () => {
      routeSpawns([[`${P}/merge_requests/5/`, { stdout: '{}' }]]);
      await service.approvePullRequest('ws', REPO, 5);
      expect(endpoints()).toEqual([`${P}/merge_requests/5/approve`]);
    });

    it('comment posts a note', async () => {
      routeSpawns([[`${P}/merge_requests/5/notes`, { stdout: '{}' }]]);
      await service.commentOnPullRequest('ws', REPO, 5, 'hi');
      expect(calls()[0]).toContain('body=hi');
    });

    it.each([
      ['approve', (s: GlabApiService) => s.approvePullRequest('ws', REPO, 5)],
      ['comment', (s: GlabApiService) => s.commentOnPullRequest('ws', REPO, 5, 'x')],
      ['merge', (s: GlabApiService) => s.mergePullRequest('ws', REPO, 5, 'merge')],
    ])('%s clears the MR and its paginated reads but not other MRs', async (_name, mutate) => {
      routeSpawns([
        [`${P}/merge_requests/5/notes?`, { stdout: ndjson([]) }],
        [`${P}/merge_requests/5/diffs`, { stdout: ndjson([]) }],
        [`${P}/merge_requests/5/approvals`, { stdout: '{}' }],
        [`${P}/merge_requests/5/discussions`, { stdout: ndjson([]) }],
        [`${P}/merge_requests/5/`, { stdout: JSON.stringify({ state: 'merged' }) }],
        [`${P}/merge_requests/5`, { stdout: JSON.stringify(mrJson(5, 'opened')) }],
        [`${P}/merge_requests/50`, { stdout: JSON.stringify(mrJson(50, 'opened')) }],
      ]);
      await service.getPullRequest('ws', REPO, 5);
      await service.getPullRequest('ws', REPO, 50);
      await service.getConversation('ws', REPO, 5);
      await service.getPullRequestFiles('ws', REPO, 5);
      spawnMock.mockClear();

      await mutate(service);
      const mutationCalls = spawnMock.mock.calls.length;

      await service.getPullRequest('ws', REPO, 5);
      await service.getConversation('ws', REPO, 5);
      await service.getPullRequestFiles('ws', REPO, 5);
      await service.getPullRequest('ws', REPO, 50);
      const after = endpoints().slice(mutationCalls);
      expect(after).toContain(`${P}/merge_requests/5`);
      expect(after.some((e) => e.includes('/merge_requests/5/notes'))).toBe(true);
      expect(after.some((e) => e.includes('/merge_requests/5/approvals'))).toBe(true);
      expect(after.some((e) => e.includes('/merge_requests/5/diffs'))).toBe(true);
      expect(after).not.toContain(`${P}/merge_requests/50`);
    });
  });
});
