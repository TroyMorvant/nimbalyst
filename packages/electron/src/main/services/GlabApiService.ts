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
import {
  cacheRemoteKey,
  hostedIssueCacheId,
  makeChangeRequestId,
  toStoredChangeRequestRow,
} from './sourceHost/cacheKeys';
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
  mapIssueNoteToComment,
  mapIssueToRow,
  mapJobToCheckRow,
  mapLabelEventToRow,
  mapMergeRequestToRow,
  mapNoteToTimeline,
  mapStateEventToRow,
  describeMergeBlock,
  type GlabCommit,
  type GlabDiff,
  type GlabDiscussion,
  type GlabIssue,
  type GlabLabelEvent,
  type GlabJob,
  type GlabMergeRequest,
  type GlabNote,
  type GlabStateEvent,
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

type GlabSpawnRaw = Awaited<ReturnType<typeof spawnGlabApi>>;
type GlabSpawnResult = GlabSpawnRaw & { durationMs: number };

/**
 * glab prints `ERROR Oauth2: "invalid_grant" ...` when its OAuth token refresh is
 * rejected, which is what a process that loses a concurrent refresh sees.
 */
export function isOAuthRefreshRace(result: { stderr: string; stdout: string }): boolean {
  return /invalid_grant/i.test(result.stderr) || /invalid_grant/i.test(result.stdout);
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

/** Issue pages fetched when no `since` is given, matching the GitHub provider. */
const MAX_INITIAL_ISSUE_PAGES = 10;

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
  /** Cacheable reads currently running, keyed like the TTL cache, so overlapping identical reads share one process. */
  private readonly inFlightReads = new Map<string, Promise<string>>();
  /** Every glab process currently running, per API host. */
  private readonly inFlightByHost = new Map<string, Set<Promise<GlabSpawnRaw>>>();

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
      // Identical overlapping reads share one glab process: fewer processes racing to
      // refresh glab's single-use OAuth token when it has just expired.
      const shared = this.inFlightReads.get(cacheKey);
      if (shared) return shared;
      const read = this.runGlab(args, repo, cacheTtlMs, cacheKey, opts.validate).finally(() => {
        this.inFlightReads.delete(cacheKey);
      });
      this.inFlightReads.set(cacheKey, read);
      return read;
    }
    return this.runGlab(args, repo, cacheTtlMs, cacheKey, opts.validate);
  }

  /**
   * Spawn glab, tracking the call per host. glab refreshes an expired OAuth token
   * with a single-use refresh token, so when several glab processes start at the
   * moment the token expires, one refreshes it and the others fail with
   * `invalid_grant` even though the user is still signed in. On that error, wait
   * for the host's other in-flight calls (the refresh winner saves the new token)
   * and retry once. An auth failure means the request never reached GitLab, so
   * retrying a mutation cannot apply it twice.
   */
  private async runGlab(
    args: string[],
    repo: RepoRef,
    cacheTtlMs: number | undefined,
    cacheKey: string,
    validate: ((stdout: string) => void) | undefined,
  ): Promise<string> {
    let result = await this.trackedSpawn(args, repo.host);
    if (result.exitCode !== 0 && isOAuthRefreshRace(result)) {
      logger.info('glab OAuth refresh lost a race; retrying once', { host: repo.host });
      await Promise.allSettled([...(this.inFlightByHost.get(repo.host) ?? [])]);
      result = await this.trackedSpawn(args, repo.host);
    }
    return this.finishGlab(args, repo, cacheTtlMs, cacheKey, validate, result);
  }

  private async trackedSpawn(args: string[], host: string): Promise<GlabSpawnResult> {
    const t0 = this.now();
    const call = spawnGlabApi(args, host);
    let calls = this.inFlightByHost.get(host);
    if (!calls) {
      calls = new Set();
      this.inFlightByHost.set(host, calls);
    }
    calls.add(call);
    try {
      const result = await call;
      return { ...result, durationMs: this.now() - t0 };
    } finally {
      calls.delete(call);
    }
  }

  private finishGlab(
    args: string[],
    repo: RepoRef,
    cacheTtlMs: number | undefined,
    cacheKey: string,
    validate: ((stdout: string) => void) | undefined,
    result: GlabSpawnResult,
  ): string {
    const durationMs = result.durationMs;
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
      validate?.(result.stdout);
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
   * Drop every cached response for one item (MR or issue): the item itself and
   * its paginated children. The item key is matched exactly (or followed by `/`
   * or `?`) so item 1 never clears item 12. Also drops this project's cached
   * list responses (`<listPath>?...`). Other projects and hosts are untouched.
   */
  private clearItemCache(repo: RepoRef, itemPath: string, listPath: string): void {
    const hostPrefix = `${repo.host}\u0000`;
    this.cache.clearWhere((key) => {
      if (!key.startsWith(hostPrefix)) return false;
      const endpoint = key.split('\u0000').slice(2).join('\u0000');
      return (
        endpoint === itemPath ||
        endpoint.startsWith(`${itemPath}/`) ||
        endpoint.startsWith(`${itemPath}?`) ||
        endpoint.startsWith(`${listPath}?`)
      );
    });
  }

  private clearMergeRequestCache(repo: RepoRef, number: number): void {
    this.clearItemCache(repo, this.mrPath(repo, number), `projects/${projectId(repo.path)}/merge_requests`);
  }

  private clearIssueCache(repo: RepoRef, number: number): void {
    this.clearItemCache(repo, this.issuePath(repo, number), `projects/${projectId(repo.path)}/issues`);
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

  /**
   * GitLab's refusal text is bare ("405 Method Not Allowed"). Refetch the MR,
   * bypassing the cache, and append why it is blocked; keep GitLab's text alone
   * if the refetch fails or the MR now reports itself mergeable.
   */
  private async explainMergeRefusal(repo: RepoRef, number: number, message: string): Promise<string> {
    try {
      const mr = await this.fetchMergeRequest(repo, number, true);
      const status = mr.detailed_merge_status;
      if (typeof status !== 'string' || !status || status === 'mergeable') return message;
      return `${message}. ${describeMergeBlock(status)}`;
    } catch (refetchError) {
      logger.warn('merge refusal refetch failed', { number, error: refetchError });
      return message;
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
        throw new Error(await this.explainMergeRefusal(repo, number, gitlabErrorMessage(error)));
      }
      throw error;
    } finally {
      this.clearMergeRequestCache(repo, number);
    }
  }

  // ----- Issues ------------------------------------------------------------

  private issuePath(repo: RepoRef, number: number): string {
    return `projects/${projectId(repo.path)}/issues/${number}`;
  }

  async listIssues(workspacePath: string, repo: RepoRef, options: GithubIssueListOptions = {}): Promise<HostedIssueRow[]> {
    const state = options.state ?? 'open';
    if (state !== 'open' && state !== 'closed' && state !== 'all') {
      throw new Error(`Invalid GitLab issue state: ${String(state)}`);
    }
    const perPage = options.perPage ?? PAGE_SIZE;
    if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > 100) {
      throw new Error(`Invalid GitLab issues perPage: ${String(perPage)}`);
    }
    let since: string | undefined;
    if (options.since !== undefined) {
      const time = Date.parse(options.since);
      if (!Number.isFinite(time)) throw new Error(`Invalid GitLab issues since timestamp: ${options.since}`);
      since = new Date(time).toISOString();
    }

    const payloads: GlabIssue[] = [];
    for (let page = 1; ; page += 1) {
      const params = new URLSearchParams({
        state: state === 'open' ? 'opened' : state,
        order_by: 'updated_at',
        sort: 'desc',
        per_page: String(perPage),
      });
      if (since) params.set('updated_after', since);
      params.set('page', String(page));
      const stdout = await this.glab(
        buildGlabArgs(repo.host, `projects/${projectId(repo.path)}/issues?${params.toString()}`),
        repo,
        LIST_TTL_MS,
        { validate: (body) => void parseIssueArray(body) },
      );
      const pagePayloads = parseIssueArray(stdout);
      payloads.push(...pagePayloads);
      if (pagePayloads.length < perPage) break;
      if (!since && page >= MAX_INITIAL_ISSUE_PAGES) {
        logger.warn('Initial GitLab issue poll truncated', {
          workspacePath,
          remote: repo.path,
          pageLimit: MAX_INITIAL_ISSUE_PAGES,
          perPage,
        });
        break;
      }
    }
    const fetchedAt = this.now();
    const rows = payloads.map((payload) => mapIssueToRow(repo, workspacePath, payload, fetchedAt));
    await this.issuesStore.upsertList(rows.map((row) => ({ ...row, remote: cacheRemoteKey(repo) })));
    return rows;
  }

  async getIssue(workspacePath: string, repo: RepoRef, number: number): Promise<HostedIssueRow> {
    const payload = await this.glabObject<GlabIssue>(repo, this.issuePath(repo, number), DETAIL_TTL_MS);
    const row = mapIssueToRow(repo, workspacePath, payload, this.now());
    await this.issuesStore.upsertOne({ ...row, remote: cacheRemoteKey(repo) });
    return row;
  }

  async getIssueComments(workspacePath: string, repo: RepoRef, number: number): Promise<HostedIssueCommentRow[]> {
    const notes = await this.glabList<GlabNote>(
      repo,
      `${this.issuePath(repo, number)}/notes?sort=asc&per_page=${PAGE_SIZE}`,
      DETAIL_TTL_MS,
    );
    const issueId = hostedIssueCacheId(workspacePath, repo, number);
    const fetchedAt = this.now();
    const rows = notes
      .map((note) => mapIssueNoteToComment(issueId, note, fetchedAt))
      .filter((row): row is HostedIssueCommentRow => row !== null);
    await this.issuesStore.replaceComments(issueId, rows);
    return rows;
  }

  async getIssueTimeline(workspacePath: string, repo: RepoRef, number: number): Promise<HostedIssueEventRow[]> {
    const base = this.issuePath(repo, number);
    const [stateEvents, labelEvents] = await Promise.all([
      this.glabList<GlabStateEvent>(repo, `${base}/resource_state_events?per_page=${PAGE_SIZE}`, DETAIL_TTL_MS),
      this.glabList<GlabLabelEvent>(repo, `${base}/resource_label_events?per_page=${PAGE_SIZE}`, DETAIL_TTL_MS),
    ]);
    const issueId = hostedIssueCacheId(workspacePath, repo, number);
    const fetchedAt = this.now();
    const rows = [
      ...stateEvents.map((ev) => mapStateEventToRow(issueId, ev, fetchedAt)),
      ...labelEvents.map((ev) => mapLabelEventToRow(issueId, ev, fetchedAt)),
    ]
      .filter((row): row is HostedIssueEventRow => row !== null)
      .sort((a, b) => a.createdAt - b.createdAt);
    await this.issuesStore.replaceEvents(issueId, rows);
    return rows;
  }

  async commentOnIssue(workspacePath: string, repo: RepoRef, number: number, body: string): Promise<HostedIssueCommentRow> {
    if (typeof body !== 'string' || body.trim().length === 0) {
      throw new Error('GitLab issue comment body required');
    }
    try {
      const stdout = await this.glab(
        buildGlabArgs(repo.host, `${this.issuePath(repo, number)}/notes`, {
          method: 'POST',
          fields: { body: body.trim() },
        }),
        repo,
      );
      const row = mapIssueNoteToComment(
        hostedIssueCacheId(workspacePath, repo, number),
        JSON.parse(stdout.trim()) as GlabNote,
        this.now(),
      );
      if (!row) throw new Error('GitLab returned a system note for the issue comment');
      await this.issuesStore.upsertComment(row);
      return row;
    } finally {
      this.clearIssueCache(repo, number);
    }
  }

  async setIssueState(workspacePath: string, repo: RepoRef, number: number, state: 'open' | 'closed'): Promise<HostedIssueRow> {
    if (state !== 'open' && state !== 'closed') {
      throw new Error(`Invalid writable GitLab issue state: ${String(state)}`);
    }
    try {
      const stdout = await this.glab(
        buildGlabArgs(repo.host, this.issuePath(repo, number), {
          method: 'PUT',
          fields: { state_event: state === 'closed' ? 'close' : 'reopen' },
        }),
        repo,
      );
      const row = mapIssueToRow(repo, workspacePath, JSON.parse(stdout.trim()) as GlabIssue, this.now());
      await this.issuesStore.upsertOne({ ...row, remote: cacheRemoteKey(repo) });
      return row;
    } finally {
      this.clearIssueCache(repo, number);
    }
  }

  async getIssuePollCursor(workspacePath: string, repo: RepoRef): Promise<number | null> {
    return this.issuesStore.getPollCursor(workspacePath, cacheRemoteKey(repo));
  }

  async setIssuePollCursor(workspacePath: string, repo: RepoRef, cursor: number): Promise<void> {
    if (!Number.isFinite(cursor) || cursor < 0) {
      throw new Error(`Invalid GitLab issue poll cursor: ${String(cursor)}`);
    }
    await this.issuesStore.setPollCursor(workspacePath, cacheRemoteKey(repo), cursor);
  }
}

function parseIssueArray(stdout: string): GlabIssue[] {
  const parsed = JSON.parse(stdout.trim() || '[]') as unknown;
  if (!Array.isArray(parsed)) throw new Error('GitLab issues list returned a non-array payload');
  return parsed as GlabIssue[];
}
