/**
 * GlabApiService - the GitLab source-host provider. Every call goes through
 * `glab api --hostname <host>`, so Nimbalyst never reads or stores a GitLab
 * token. `glab` has no response cache, so responses are cached in-process
 * (TtlCache). Merge request reads land in the same PR cache tables as GitHub,
 * keyed by the provider-qualified remote key.
 */

import log from 'electron-log/main';
import type { ProviderId, RepoRef } from '../../shared/sourceHost';
import type { SourceHostProvider } from './sourceHost/SourceHostProvider';
import { makeChangeRequestId, toStoredChangeRequestRow } from './sourceHost/cacheKeys';
import type {
  ChangeRequestCheckRow,
  ChangeRequestCommitRow,
  ChangeRequestFileRow,
  ChangeRequestRow,
  PullRequestsStore,
} from './PullRequestsStore';
import type {
  GithubIssuesStore,
  HostedIssueCommentRow,
  HostedIssueEventRow,
  HostedIssueRow,
} from './GithubIssuesStore';
import type {
  ListFilters,
  MergeMethod,
  MergeResult,
  RepoCapabilities,
  ReviewThread,
  ReviewThreadsResult,
  TimelineEntry,
} from './GhApiService';
import type { GithubIssueListOptions } from './GhApiService.issues';
import {
  DETAIL_TTL_MS,
  GlabApiError,
  LIST_TTL_MS,
  TtlCache,
  buildGlabArgs,
  parseNdjson,
  projectId,
  spawnGlabApi,
} from './glabApiHelpers';
import {
  mapCommitToRow,
  mapDiffToFileRow,
  mapDiscussionToThread,
  mapJobToCheckRow,
  mapMergeRequestToRow,
  mapNoteToTimeline,
  type GlabCommit,
  type GlabDiff,
  type GlabDiscussion,
  type GlabJob,
  type GlabMergeRequest,
  type GlabNote,
  type GlabUser,
} from './glabMappers';

const logger = log.scope('GlabApiService');

const PAGE_SIZE = 100;
// Cap per-commit stat fetches so a large MR does not spawn hundreds of glab processes.
const COMMIT_STATS_CAP = 100;
const COMMIT_STATS_CONCURRENCY = 5;

/** Cache key: host and endpoint first so one MR's entries share a clearable prefix. */
function cacheKeyFor(host: string, args: string[]): string {
  const paginate = args.includes('--paginate');
  return `${host}\u0000${paginate ? 'p' : 's'}\u0000${args[args.length - 1]}`;
}

/** Statuses GitLab uses to refuse a merge (not allowed, not mergeable, SHA mismatch, unprocessable). */
const MERGE_REFUSAL_STATUSES = new Set([405, 406, 409, 422]);

/** GitLab's own `message` from the JSON error body, falling back to stderr. */
function gitlabErrorMessage(error: GlabApiError): string {
  try {
    const body = JSON.parse(error.stdout) as { message?: unknown; error?: unknown };
    const text = body.message ?? body.error;
    if (typeof text === 'string' && text) return text;
    if (text != null) return JSON.stringify(text);
  } catch {
    // not a JSON body
  }
  return error.stderr.trim() || error.message;
}

const NOT_IMPLEMENTED = 'Not implemented for GitLab yet';

/** Run async `task` over `items` with bounded concurrency. */
async function forEachWithConcurrency<T>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      await task(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
}

interface GlabProject {
  visibility?: string;
  squash_option?: string;
  remove_source_branch_after_merge?: boolean | null;
  permissions?: {
    project_access?: { access_level?: number } | null;
    group_access?: { access_level?: number } | null;
  } | null;
}

interface GlabApprovals {
  approved_by?: Array<{ user?: GlabUser | null; approved_at?: string | null }>;
}

export class GlabApiService implements SourceHostProvider {
  readonly id: ProviderId = 'gitlab';
  private readonly now: () => number;
  private readonly cache: TtlCache;
  /** Viewer username per API host, kept for the life of the process. */
  private readonly viewerByHost = new Map<string, string>();

  constructor(
    private readonly store: PullRequestsStore,
    private readonly issuesStore: GithubIssuesStore,
    opts: { now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.cache = new TtlCache(this.now);
  }

  fetchChangeRefspec(number: number, localBranch: string): string {
    return `merge-requests/${number}/head:${localBranch}`;
  }

  /**
   * One choke point for glab. Non-zero exit -> GlabApiError carrying stderr,
   * stdout (the JSON error body) and the parsed HTTP status. With `cacheTtlMs`
   * the stdout is cached under `<host>\0<p|s>\0<endpoint>` (p = paginated);
   * `bypassCache` skips the read but still refreshes the entry. `validate`
   * runs before caching so a body that fails to parse is never stored.
   */
  private async glab(
    args: string[],
    repo: RepoRef,
    cacheTtlMs?: number,
    opts: { bypassCache?: boolean; validate?: (stdout: string) => void } = {},
  ): Promise<string> {
    const cacheKey = cacheKeyFor(repo.host, args);
    if (cacheTtlMs && !opts.bypassCache) {
      const hit = this.cache.get(cacheKey);
      if (hit !== undefined) return hit;
    }
    const t0 = this.now();
    const result = await spawnGlabApi(args, repo.host);
    const durationMs = this.now() - t0;
    const endpoint = args[args.length - 1];
    if (result.exitCode !== 0) {
      logger.warn('glab api failed', { endpoint, exitCode: result.exitCode });
      throw new GlabApiError(`glab api ${endpoint} failed`, {
        stderr: result.stderr,
        stdout: result.stdout,
        exitCode: result.exitCode,
        hostname: repo.host,
      });
    }
    if (durationMs > 2000) {
      logger.info('glab api slow', { endpoint, durationMs });
    }
    if (cacheTtlMs) {
      opts.validate?.(result.stdout);
      this.cache.set(cacheKey, result.stdout, cacheTtlMs);
    }
    return result.stdout;
  }

  private async glabList<T>(repo: RepoRef, endpoint: string, cacheTtlMs: number, bypassCache = false): Promise<T[]> {
    const stdout = await this.glab(buildGlabArgs(repo.host, endpoint, { paginate: true }), repo, cacheTtlMs, {
      bypassCache,
      validate: (body) => void parseNdjson<T>(body),
    });
    return parseNdjson<T>(stdout);
  }

  private async glabObject<T>(repo: RepoRef, endpoint: string, cacheTtlMs: number, bypassCache = false): Promise<T> {
    const stdout = await this.glab(buildGlabArgs(repo.host, endpoint), repo, cacheTtlMs, {
      bypassCache,
      validate: (body) => void JSON.parse(body.trim()),
    });
    return JSON.parse(stdout.trim()) as T;
  }

  private mrPath(repo: RepoRef, number: number): string {
    return `projects/${projectId(repo.path)}/merge_requests/${number}`;
  }

  /**
   * The single-MR payload (with head_pipeline and diff_refs). Cached for
   * DETAIL_TTL_MS so checks and review threads reuse what getPullRequest fetched.
   */
  private fetchMergeRequest(repo: RepoRef, number: number, bypassCache = false): Promise<GlabMergeRequest> {
    return this.glabObject<GlabMergeRequest>(repo, this.mrPath(repo, number), DETAIL_TTL_MS, bypassCache);
  }

  async listPullRequests(
    workspaceId: string,
    repo: RepoRef,
    filters: ListFilters = {},
  ): Promise<ChangeRequestRow[]> {
    const state = filters.state ?? 'open';
    const params = new URLSearchParams({
      state: state === 'open' ? 'opened' : 'all',
      order_by: 'updated_at',
      sort: 'desc',
      per_page: String(PAGE_SIZE),
    });
    if (filters.awaitingMyReview) {
      const viewer = await this.getViewerLogin(workspaceId, repo);
      if (!viewer) return [];
      params.set('state', 'opened');
      params.set('reviewer_username', viewer);
    }
    const payloads = await this.glabList<GlabMergeRequest>(
      repo,
      `projects/${projectId(repo.path)}/merge_requests?${params.toString()}`,
      LIST_TTL_MS,
    );
    const fetchedAt = this.now();
    let rows = payloads.map((mr) => mapMergeRequestToRow(repo, workspaceId, mr, fetchedAt));
    if (state === 'closed' && !filters.awaitingMyReview) {
      rows = rows.filter((r) => r.state === 'closed' || r.state === 'merged');
    }
    if (filters.withConflicts) {
      rows = rows.filter((r) => r.mergeable === 'conflicting');
    }
    if (filters.search) {
      const needle = filters.search.toLowerCase();
      rows = rows.filter((r) => r.title.toLowerCase().includes(needle) || String(r.number).includes(needle));
    }
    await this.store.upsertList(rows.map((row) => toStoredChangeRequestRow(row, repo)));
    return rows;
  }

  async getPullRequest(
    workspaceId: string,
    repo: RepoRef,
    number: number,
    options: { noCache?: boolean } = {},
  ): Promise<ChangeRequestRow> {
    const mr = await this.fetchMergeRequest(repo, number, options.noCache === true);
    const row = mapMergeRequestToRow(repo, workspaceId, mr, this.now());
    await this.store.upsertOne(toStoredChangeRequestRow(row, repo));
    return row;
  }

  async getPullRequestFiles(
    _workspaceId: string,
    repo: RepoRef,
    number: number,
  ): Promise<ChangeRequestFileRow[]> {
    const diffs = await this.glabList<GlabDiff>(repo, `${this.mrPath(repo, number)}/diffs?per_page=${PAGE_SIZE}`, DETAIL_TTL_MS);
    const prId = makeChangeRequestId(repo, number);
    const fetchedAt = this.now();
    const files = diffs.map((d) => mapDiffToFileRow(prId, d, fetchedAt));
    await this.store.replaceFiles(prId, files);
    return files;
  }

  async getPullRequestCommits(
    _workspaceId: string,
    repo: RepoRef,
    number: number,
  ): Promise<ChangeRequestCommitRow[]> {
    const payloads = await this.glabList<GlabCommit>(
      repo,
      `${this.mrPath(repo, number)}/commits?per_page=${PAGE_SIZE}`,
      DETAIL_TTL_MS,
    );
    const prId = makeChangeRequestId(repo, number);
    const commits = payloads.map((c) => mapCommitToRow(prId, c));

    // The MR commits list has no stats; backfill from the single-commit endpoint.
    // Best-effort: a failed fetch leaves that commit at 0/0.
    await forEachWithConcurrency(commits.slice(0, COMMIT_STATS_CAP), COMMIT_STATS_CONCURRENCY, async (commit) => {
      try {
        const detail = await this.glabObject<{ stats?: { additions?: number; deletions?: number } }>(
          repo,
          `projects/${projectId(repo.path)}/repository/commits/${encodeURIComponent(commit.sha)}`,
          DETAIL_TTL_MS,
        );
        commit.additions = detail.stats?.additions ?? 0;
        commit.deletions = detail.stats?.deletions ?? 0;
      } catch (error) {
        logger.warn('commit stats fetch failed', { sha: commit.sha, error });
      }
    });

    await this.store.replaceCommits(prId, commits);
    return commits;
  }

  async getPullRequestChecks(
    _workspaceId: string,
    repo: RepoRef,
    number: number,
  ): Promise<ChangeRequestCheckRow[]> {
    const mr = await this.fetchMergeRequest(repo, number);
    const prId = makeChangeRequestId(repo, number);
    const pipelineId = mr.head_pipeline?.id;
    let checks: ChangeRequestCheckRow[] = [];
    if (pipelineId != null) {
      const jobs = await this.glabList<GlabJob>(
        repo,
        `projects/${projectId(repo.path)}/pipelines/${pipelineId}/jobs?per_page=${PAGE_SIZE}`,
        DETAIL_TTL_MS,
      );
      const fetchedAt = this.now();
      checks = jobs.map((job) => mapJobToCheckRow(prId, job, fetchedAt));
    }
    await this.store.replaceChecks(prId, checks);
    return checks;
  }

  async getConversation(
    _workspaceId: string,
    repo: RepoRef,
    number: number,
    options: { noCache?: boolean } = {},
  ): Promise<TimelineEntry[]> {
    const bypass = options.noCache === true;
    const entries: TimelineEntry[] = [];

    try {
      const notes = await this.glabList<GlabNote>(
        repo,
        `${this.mrPath(repo, number)}/notes?sort=asc&order_by=created_at&per_page=${PAGE_SIZE}`,
        DETAIL_TTL_MS,
        bypass,
      );
      for (const note of notes) {
        const entry = mapNoteToTimeline(note);
        if (entry) entries.push(entry);
      }
    } catch (error) {
      logger.warn('MR notes fetch failed', { error });
    }

    try {
      const approvals = await this.glabObject<GlabApprovals>(
        repo,
        `${this.mrPath(repo, number)}/approvals`,
        DETAIL_TTL_MS,
        bypass,
      );
      for (const approval of approvals.approved_by ?? []) {
        const at = approval.approved_at ? Date.parse(approval.approved_at) : Number.NaN;
        entries.push({
          id: `a_${approval.user?.id ?? approval.user?.username ?? entries.length}`,
          type: 'review',
          authorLogin: approval.user?.username ?? null,
          authorAvatarUrl: approval.user?.avatar_url ?? null,
          body: '',
          state: 'APPROVED',
          createdAt: Number.isNaN(at) ? 0 : at,
          url: null,
        });
      }
    } catch (error) {
      logger.warn('MR approvals fetch failed', { error });
    }

    entries.sort((a, b) => a.createdAt - b.createdAt);
    return entries;
  }

  async getReviewThreads(
    _workspaceId: string,
    repo: RepoRef,
    number: number,
  ): Promise<ReviewThreadsResult> {
    const discussions = await this.glabList<GlabDiscussion>(
      repo,
      `${this.mrPath(repo, number)}/discussions?per_page=${PAGE_SIZE}`,
      DETAIL_TTL_MS,
    );
    const mr = await this.fetchMergeRequest(repo, number);
    const headSha = mr.diff_refs?.head_sha ?? null;
    const threads = discussions
      .map((d) => mapDiscussionToThread(d, headSha))
      .filter((t): t is ReviewThread => t !== null);
    return { threads, truncated: false };
  }

  async getFileContents(_workspaceId: string, repo: RepoRef, ref: string, path: string): Promise<string> {
    const endpoint = `projects/${projectId(repo.path)}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(ref)}`;
    try {
      // The raw endpoint returns the file body, not JSON.
      return await this.glab(buildGlabArgs(repo.host, endpoint), repo, DETAIL_TTL_MS);
    } catch (error) {
      // One side of an added/removed/renamed file legitimately does not exist at the ref.
      if (error instanceof GlabApiError && error.status === 404) return '';
      throw error;
    }
  }

  async getViewerLogin(_workspaceId: string, repo: RepoRef): Promise<string | null> {
    const cached = this.viewerByHost.get(repo.host);
    if (cached) return cached;
    const user = await this.glabObject<{ username?: string }>(repo, 'user', 0);
    if (!user.username) return null;
    this.viewerByHost.set(repo.host, user.username);
    return user.username;
  }

  async getRepoCapabilities(workspaceId: string, repo: RepoRef): Promise<RepoCapabilities> {
    const project = await this.glabObject<GlabProject>(repo, `projects/${projectId(repo.path)}`, LIST_TTL_MS);
    const level = Math.max(
      project.permissions?.project_access?.access_level ?? 0,
      project.permissions?.group_access?.access_level ?? 0,
      0,
    );
    let viewerLogin: string | null = null;
    try {
      viewerLogin = await this.getViewerLogin(workspaceId, repo);
    } catch (error) {
      logger.warn('viewer login fetch failed', { error });
    }
    return {
      viewerLogin,
      permissions: {
        pull: level >= 10 || project.visibility === 'public' || project.visibility === 'internal',
        triage: level >= 20,
        push: level >= 30,
        maintain: level >= 40,
        admin: level >= 50,
      },
      // GitLab merges with the project's configured merge method.
      allowMergeCommit: true,
      allowSquashMerge: project.squash_option !== 'never',
      allowRebaseMerge: false,
      deleteBranchOnMerge: project.remove_source_branch_after_merge === true,
    };
  }

  // ----- Mutations: Task 5 -------------------------------------------------

  /**
   * Drop every cached response for one MR: the MR itself and its paginated
   * notes, discussions, diffs, commits and approvals. The MR key is matched
   * exactly (or followed by `/` or `?`) so MR 1 never clears MR 12.
   */
  private clearMergeRequestCache(repo: RepoRef, number: number): void {
    const mr = this.mrPath(repo, number);
    const hostPrefix = `${repo.host}\u0000`;
    this.cache.clearWhere((key) => {
      if (!key.startsWith(hostPrefix)) return false;
      const endpoint = key.split('\u0000').slice(2).join('\u0000');
      return endpoint === mr || endpoint.startsWith(`${mr}/`) || endpoint.startsWith(`${mr}?`);
    });
  }

  private async postNote(repo: RepoRef, number: number, body: string): Promise<void> {
    await this.glab(
      buildGlabArgs(repo.host, `${this.mrPath(repo, number)}/notes`, { method: 'POST', fields: { body } }),
      repo,
    );
  }

  async approvePullRequest(_w: string, repo: RepoRef, number: number, body?: string): Promise<void> {
    try {
      await this.glab(buildGlabArgs(repo.host, `${this.mrPath(repo, number)}/approve`, { method: 'POST' }), repo);
      if (body && body.trim()) await this.postNote(repo, number, body);
    } finally {
      this.clearMergeRequestCache(repo, number);
    }
  }

  async commentOnPullRequest(_w: string, repo: RepoRef, number: number, body: string): Promise<void> {
    try {
      await this.postNote(repo, number, body);
    } finally {
      this.clearMergeRequestCache(repo, number);
    }
  }

  async mergePullRequest(
    _w: string,
    repo: RepoRef,
    number: number,
    method: MergeMethod,
    opts: { commitTitle?: string; commitMessage?: string } = {},
  ): Promise<MergeResult> {
    if (method === 'rebase') {
      throw new Error('Rebase merge is not available for GitLab merge requests');
    }
    const squash = method === 'squash';
    const fields: Record<string, string | boolean> = { squash };
    const message = [opts.commitTitle, opts.commitMessage].filter((part) => part && part.length > 0).join('\n\n');
    if (message) fields[squash ? 'squash_commit_message' : 'merge_commit_message'] = message;

    try {
      const stdout = await this.glab(
        buildGlabArgs(repo.host, `${this.mrPath(repo, number)}/merge`, { method: 'PUT', fields }),
        repo,
      );
      const response = JSON.parse(stdout.trim()) as {
        state?: string;
        merge_commit_sha?: string | null;
        squash_commit_sha?: string | null;
        merge_when_pipeline_succeeds?: boolean;
      };
      const merged = response.state === 'merged';
      const result: MergeResult = {
        merged,
        sha: response.merge_commit_sha ?? response.squash_commit_sha ?? null,
      };
      if (!merged && response.merge_when_pipeline_succeeds === true) {
        result.message = 'Merge will happen when the pipeline succeeds';
      }
      return result;
    } catch (error) {
      if (error instanceof GlabApiError && error.status != null && MERGE_REFUSAL_STATUSES.has(error.status)) {
        throw new Error(gitlabErrorMessage(error));
      }
      throw error;
    } finally {
      this.clearMergeRequestCache(repo, number);
    }
  }

  // ----- Issues: Task 6 ----------------------------------------------------

  async listIssues(_w: string, _r: RepoRef, _o?: GithubIssueListOptions): Promise<HostedIssueRow[]> {
    throw new Error(NOT_IMPLEMENTED);
  }

  async getIssue(_w: string, _r: RepoRef, _n: number): Promise<HostedIssueRow> {
    throw new Error(NOT_IMPLEMENTED);
  }

  async getIssueComments(_w: string, _r: RepoRef, _n: number): Promise<HostedIssueCommentRow[]> {
    throw new Error(NOT_IMPLEMENTED);
  }

  async getIssueTimeline(_w: string, _r: RepoRef, _n: number): Promise<HostedIssueEventRow[]> {
    throw new Error(NOT_IMPLEMENTED);
  }

  async commentOnIssue(_w: string, _r: RepoRef, _n: number, _body: string): Promise<HostedIssueCommentRow> {
    throw new Error(NOT_IMPLEMENTED);
  }

  async setIssueState(_w: string, _r: RepoRef, _n: number, _state: 'open' | 'closed'): Promise<HostedIssueRow> {
    throw new Error(NOT_IMPLEMENTED);
  }

  async getIssuePollCursor(_w: string, _r: RepoRef): Promise<number | null> {
    throw new Error(NOT_IMPLEMENTED);
  }

  async setIssuePollCursor(_w: string, _r: RepoRef, _cursor: number): Promise<void> {
    throw new Error(NOT_IMPLEMENTED);
  }
}
