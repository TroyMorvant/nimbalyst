/**
 * RendererPullRequestService - Renderer-side facade for the PR review panel
 * IPC channels registered in `PullRequestHandlers`.
 *
 * Thin wrappers over `window.electronAPI.pr*` that unwrap the `IPCResponse`
 * envelope and throw on failure, so React components can `await` and
 * `try/catch` without inspecting the boolean `success` flag everywhere.
 */

import type {
  ChangeRequestRow as MainChangeRequestRow,
  ChangeRequestFileRow as MainChangeRequestFileRow,
  ChangeRequestCommitRow as MainChangeRequestCommitRow,
  ChangeRequestCheckRow as MainChangeRequestCheckRow,
  Reviewer as MainPullRequestReviewer,
} from '../../main/services/PullRequestsStore';
import type {
  TimelineEntry as MainPullRequestTimelineEntry,
  ListFilters as MainChangeRequestListFilters,
  MergeMethod as MainMergeMethod,
  ReviewThread as MainReviewThread,
  ReviewThreadsResult as MainReviewThreadsResult,
} from '../../main/services/GhApiService';
import type { PrPermissions as MainPrPermissions } from '../../main/services/prPermissions';
import type { ProviderId, RepoRef, SourceHostResolution } from '../../shared/sourceHost';

/** Per-project provider override stored by the main process. */
export type SourceHostOverrideValue = { provider: ProviderId | 'none'; apiHost?: string };

export type ChangeRequestRow = MainChangeRequestRow;
export type ChangeRequestFileRow = MainChangeRequestFileRow;
export type ChangeRequestCommitRow = MainChangeRequestCommitRow;
export type ChangeRequestCheckRow = MainChangeRequestCheckRow;
export type PullRequestReviewer = MainPullRequestReviewer;
export type PullRequestTimelineEntry = MainPullRequestTimelineEntry;
export type ChangeRequestListFilters = MainChangeRequestListFilters;
export type MergeMethod = MainMergeMethod;
export type ReviewThread = MainReviewThread;
export type ReviewThreadsResult = MainReviewThreadsResult;

/** What the user may do on a PR, per `gh` access control. */
export type PullRequestPermissions = MainPrPermissions;

function requireApi(): NonNullable<typeof window.electronAPI> {
  if (!window.electronAPI) {
    throw new Error('electronAPI not available');
  }
  return window.electronAPI;
}

function unwrap<T>(res: { success: boolean; error?: string; data?: T }, label: string): T {
  if (!res.success || res.data === undefined) {
    throw new Error(res.error || `${label} failed`);
  }
  return res.data;
}

export class RendererPullRequestService {
  /** The workspace's source host, resolved without probing any CLI. */
  async detectRemote(workspacePath: string): Promise<SourceHostResolution> {
    const res = await requireApi().prDetectRemote(workspacePath);
    return unwrap(res, 'pr:detect-remote');
  }

  /**
   * Resolve the workspace's source host. With `probe: true` an unknown host is
   * checked against each provider's CLI login; only the panel asks for that.
   * `refresh: true` discards the cached probe result for the host first.
   */
  async resolveSourceHost(
    workspacePath: string,
    opts: { probe: boolean; refresh?: boolean },
  ): Promise<SourceHostResolution> {
    const res = await requireApi().sourceHostResolve(workspacePath, opts);
    return unwrap(res, 'source-host:resolve');
  }

  /** The project's provider override, or null when detection is automatic. */
  async getSourceHostOverride(workspacePath: string): Promise<SourceHostOverrideValue | null> {
    const res = await requireApi().sourceHostGetOverride(workspacePath);
    return unwrap(res, 'source-host:get-override') ?? null;
  }

  /** Save the project's provider override; null returns to automatic detection. */
  async setSourceHostOverride(workspacePath: string, value: SourceHostOverrideValue | null): Promise<void> {
    const res = await requireApi().sourceHostSetOverride(workspacePath, value);
    unwrap(res, 'source-host:set-override');
  }

  async list(
    workspaceId: string,
    repo: RepoRef,
    filters?: ChangeRequestListFilters,
  ): Promise<ChangeRequestRow[]> {
    const res = await requireApi().prList(workspaceId, repo, filters);
    return unwrap(res, 'pr:list');
  }

  async get(workspaceId: string, repo: RepoRef, number: number): Promise<ChangeRequestRow> {
    const res = await requireApi().prGet(workspaceId, repo, number);
    return unwrap(res, 'pr:get');
  }

  async files(workspaceId: string, repo: RepoRef, number: number): Promise<ChangeRequestFileRow[]> {
    const res = await requireApi().prFiles(workspaceId, repo, number);
    return unwrap(res, 'pr:files');
  }

  async fileContents(
    workspaceId: string,
    repo: RepoRef,
    ref: string,
    path: string,
  ): Promise<string> {
    const res = await requireApi().prFileContents(workspaceId, repo, ref, path);
    const data = unwrap(res, 'pr:file-contents');
    return data.content;
  }

  async commits(
    workspaceId: string,
    repo: RepoRef,
    number: number,
  ): Promise<ChangeRequestCommitRow[]> {
    const res = await requireApi().prCommits(workspaceId, repo, number);
    return unwrap(res, 'pr:commits');
  }

  async checks(
    workspaceId: string,
    repo: RepoRef,
    number: number,
  ): Promise<ChangeRequestCheckRow[]> {
    const res = await requireApi().prChecks(workspaceId, repo, number);
    return unwrap(res, 'pr:checks');
  }

  async conversation(
    workspaceId: string,
    repo: RepoRef,
    number: number,
  ): Promise<PullRequestTimelineEntry[]> {
    const res = await requireApi().prConversation(workspaceId, repo, number);
    return unwrap(res, 'pr:conversation');
  }

  async refreshConversation(
    workspaceId: string,
    repo: RepoRef,
    number: number,
  ): Promise<PullRequestTimelineEntry[]> {
    const res = await requireApi().prConversationRefresh(workspaceId, repo, number);
    return unwrap(res, 'pr:conversation-refresh');
  }

  async refresh(workspaceId: string, repo: RepoRef, number?: number): Promise<number> {
    const res = await requireApi().prRefresh(workspaceId, repo, number);
    const data = unwrap(res, 'pr:refresh');
    return data.fetchedAt;
  }

  async reviewThreads(
    workspaceId: string,
    repo: RepoRef,
    number: number,
  ): Promise<ReviewThreadsResult> {
    const res = await requireApi().prReviewThreads(workspaceId, repo, number);
    return unwrap(res, 'pr:review-threads');
  }

  // ----- Review / merge actions + access control ------------

  async permissions(
    workspaceId: string,
    repo: RepoRef,
    number: number,
  ): Promise<PullRequestPermissions> {
    const res = await requireApi().prPermissions(workspaceId, repo, number);
    return unwrap(res, 'pr:permissions');
  }

  async approve(workspaceId: string, repo: RepoRef, number: number, body?: string): Promise<void> {
    const res = await requireApi().prApprove(workspaceId, repo, number, body);
    unwrap(res, 'pr:approve');
  }

  async comment(workspaceId: string, repo: RepoRef, number: number, body: string): Promise<void> {
    const res = await requireApi().prComment(workspaceId, repo, number, body);
    unwrap(res, 'pr:comment');
  }

  async merge(
    workspaceId: string,
    repo: RepoRef,
    number: number,
    method: MergeMethod,
    commitTitle?: string,
    commitMessage?: string,
  ): Promise<{ merged: boolean; sha: string | null }> {
    const res = await requireApi().prMerge(
      workspaceId,
      repo,
      number,
      method,
      commitTitle,
      commitMessage,
    );
    return unwrap(res, 'pr:merge');
  }

  // ----- Polling scheduler -----------------------

  async startPolling(workspacePath: string, workspaceId: string, repo: RepoRef): Promise<void> {
    const res = await requireApi().prStartPolling(workspacePath, workspaceId, repo);
    unwrap(res, 'pr:start-polling');
  }

  async stopPolling(workspacePath: string): Promise<void> {
    const res = await requireApi().prStopPolling(workspacePath);
    unwrap(res, 'pr:stop-polling');
  }

  async pollNow(workspacePath: string): Promise<void> {
    const res = await requireApi().prPollNow(workspacePath);
    unwrap(res, 'pr:poll-now');
  }

  /**
   * Fire-and-forget. The scheduler updates its foreground set when this is
   * sent and re-plans the cadence (60s foreground / 300s background).
   */
  setFocus(workspacePath: string, focused: boolean): void {
    requireApi().prFocus(workspacePath, focused);
  }

  onListUpdated(
    callback: (payload: { workspacePath: string; remote: string }) => void,
  ): () => void {
    return requireApi().onPrListUpdated(callback);
  }

  /** Create (or reuse) a worktree bound to a PR and return it. */
  async openWorktree(
    workspaceId: string,
    repo: RepoRef,
    number: number,
  ): Promise<{ id: string; name: string; path: string; branch: string }> {
    const res = await requireApi().prOpenWorktree(workspaceId, repo, number);
    return unwrap(res, 'pr:open-worktree');
  }

  /**
   * Get or create the PR's local overlay item, so a session started from the
   * panel has an item to link to. Resolves to the overlay's id.
   */
  async getOrCreateOverlay(
    workspacePath: string,
    input: { prUrl: string; title: string; status?: string; updates?: Record<string, unknown> },
  ): Promise<{ id: string; prUrl: string; created: boolean }> {
    const res = await requireApi().invoke('pr:overlay-get-or-create', workspacePath, input);
    return unwrap(res, 'pr:overlay-get-or-create');
  }

  /** Sessions the panel started for this PR before it kept overlays (NIM-7657). */
  async findReviewSessions(workspacePath: string, repo: RepoRef, number: number): Promise<string[]> {
    const res = await requireApi().invoke('pr:find-review-sessions', workspacePath, repo, number);
    return unwrap(res, 'pr:find-review-sessions');
  }

  // ----- Per-project gh account selection -------------------

  async listAccounts(): Promise<Array<{ login: string; host: string; active: boolean }>> {
    const res = await requireApi().prGhAccounts();
    return unwrap(res, 'pr:gh-accounts');
  }

  async getAccountConfig(
    workspacePath?: string,
  ): Promise<{ defaultAccount: string | null; override: string | null; effective: string | null }> {
    const res = await requireApi().prGetAccountConfig(workspacePath);
    return unwrap(res, 'pr:get-account-config');
  }

  async setDefaultAccount(login: string | null): Promise<void> {
    const res = await requireApi().prSetDefaultAccount(login);
    unwrap(res, 'pr:set-default-account');
  }

  async setAccountOverride(workspacePath: string, login: string | null): Promise<void> {
    const res = await requireApi().prSetAccountOverride(workspacePath, login);
    unwrap(res, 'pr:set-account-override');
  }
}

let instance: RendererPullRequestService | null = null;

export function getPullRequestService(): RendererPullRequestService {
  if (!instance) {
    instance = new RendererPullRequestService();
  }
  return instance;
}
