/**
 * PullRequestHandlers - IPC handlers for the integrated PR review panel.
 *
 * Covers:
 *   * CLI status probes (`pr:cli-status`, `pr:cli-refresh-status`, `pr:gh-status`, `pr:gh-refresh-status`)
 *   * Source-host resolution (`pr:detect-remote`, `source-host:resolve`,
 *     `source-host:get-override`, `source-host:set-override`)
 *   * PR cache reads + GitHub fetches via `gh api`:
 *     `pr:list`, `pr:get`, `pr:files`, `pr:file-contents`,
 *     `pr:commits`, `pr:checks`, `pr:conversation`, `pr:refresh`
 *
 * Every handler that reads or writes a change request takes a `RepoRef`,
 * validated with `assertRepoRef`, and calls the repo's provider through the
 * registry. Authentication stays inside the provider's CLI; Nimbalyst never
 * holds a token.
 */

import { BrowserWindow } from 'electron';
import fs from 'node:fs';
import { createGit } from '../services/gitClient';
import log from 'electron-log/main';
import { safeHandle, safeOn } from '../utils/ipcRegistry';
import { ghCliDetector, type GhCliStatus } from '../services/GhCliDetector';
import { glabCliDetector } from '../services/GlabCliDetector';
import {
  type ListFilters,
  type TimelineEntry,
  type MergeMethod,
  type ReviewThreadsResult,
} from '../services/GhApiService';
import {
  computePrPermissions,
  mergeableStateOf,
  viewerCanMergeOf,
  type PrPermissions,
} from '../services/prPermissions';
import { GitWorktreeService } from '../services/GitWorktreeService';
import { createWorktreeStore, type Worktree } from '../services/WorktreeStore';
import { gitOperationLock } from '../services/GitOperationLock';
import { gitRefWatcher } from '../file/GitRefWatcher';
import { getDatabase } from '../database/initialize';
import {
  getEffectiveGhAccount,
  getPrReviewDefaultGhAccount,
  setPrReviewDefaultGhAccount,
  getPrReviewGhAccountOverride,
  savePrReviewGhAccountOverride,
  getSourceHostOverride,
  setSourceHostOverride,
} from '../utils/store';
import {
  getGithubPollScheduler as getScheduler,
  getGithubPullRequestsStore as getStore,
  getProviderRegistry,
  stopGithubPollScheduler,
} from '../services/GithubServices';
import { assertRepoRef, isProviderId, isValidSourceHost } from '../services/sourceHost/assertRepoRef';
import type { SourceHostProvider } from '../services/sourceHost/SourceHostProvider';
import { cacheRemoteKey } from '../services/sourceHost/cacheKeys';
import {
  changeWebUrl,
  type ProviderId,
  type RepoRef,
  type SourceHostResolution,
} from '../../shared/sourceHost';
import { applyPrMergeToTrackers } from '../services/PrTrackerLifecycle';
import {
  getGithubPrOverlayService,
  type GithubPrOverlayInput,
  type GithubPrOverlayResult,
} from '../services/GithubPrOverlayService';
import { findPrReviewSessionIds } from '../services/prReviewSessionRecovery';
import type {
  ChangeRequestRow,
  ChangeRequestFileRow,
  ChangeRequestCommitRow,
  ChangeRequestCheckRow,
} from '../services/PullRequestsStore';
import { errorResponse, sourceHostErrorResponse, type IPCResponse } from './githubIpcErrors';

const logger = log.scope('PullRequestHandlers');

const gitWorktreeService = new GitWorktreeService();

/** Broadcast that a workspace's worktree list changed (e.g. a PR worktree was created). */
function emitWorktreeListChanged(workspacePath: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('git:status-changed', { workspacePath });
    }
  }
}

/** Broadcast that a workspace's PR list changed (e.g. a PR was merged). */
function emitPrListUpdated(workspacePath: string, remote: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('pr:list-updated', { workspacePath, remote });
    }
  }
}


/** Resolve the PR's web URL from cache, falling back to one built from the repo. */
function resolvePrUrl(cached: ChangeRequestRow | null, repo: RepoRef, number: number): string {
  return changeWebUrl(cached?.raw, repo, number);
}

function providerFor(repo: RepoRef): SourceHostProvider {
  return getProviderRegistry().getProvider(repo.provider);
}

/**
 * CLI install/auth status for a provider on a host. GitHub reuses the cached
 * `gh` status and, for any host other than github.com, asks `gh` whether it is
 * logged in there; the github.com user is dropped because it may not be the
 * account on that host. GitLab reports `glab` status for the host.
 */
async function getCliStatus(provider: ProviderId, host: string): Promise<GhCliStatus> {
  if (provider === 'gitlab') {
    return glabCliDetector.getStatus(host);
  }
  const status = await ghCliDetector.getStatus();
  if (host.toLowerCase() === 'github.com' || !status.installed) {
    return status;
  }
  const authed = await ghCliDetector.isAuthedForHost(host);
  return { installed: status.installed, version: status.version, authed, host };
}

type SourceHostOverride = { provider: ProviderId | 'none'; apiHost?: string };

function assertSourceHostOverride(value: unknown): asserts value is SourceHostOverride | null {
  if (value === null) return;
  const override = value as Partial<SourceHostOverride> | undefined;
  const valid =
    typeof override === 'object' &&
    (override.provider === 'none' || isProviderId(override.provider)) &&
    (override.apiHost === undefined || override.apiHost === '' || isValidSourceHost(override.apiHost.trim()));
  if (!valid) {
    throw new Error(`Invalid source-host override: ${JSON.stringify(value)}`);
  }
}

export function registerPullRequestHandlers(): void {
  // ----- gh CLI status -----------------------------------------

  safeHandle(
    'pr:cli-status',
    async (_event, provider: unknown, host: unknown): Promise<IPCResponse<GhCliStatus>> => {
      try {
        if (!isProviderId(provider) || !isValidSourceHost(host)) {
          throw new Error(`Invalid provider or host: ${String(provider)} ${String(host)}`);
        }
        return { success: true, data: await getCliStatus(provider, host) };
      } catch (error: unknown) {
        logger.error('pr:cli-status failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:cli-refresh-status',
    async (_event, provider: unknown, host: unknown): Promise<IPCResponse<GhCliStatus>> => {
      try {
        if (!isProviderId(provider) || !isValidSourceHost(host)) {
          throw new Error(`Invalid provider or host: ${String(provider)} ${String(host)}`);
        }
        if (provider === 'gitlab') glabCliDetector.clearCache(host);
        else ghCliDetector.clearCache();
        return { success: true, data: await getCliStatus(provider, host) };
      } catch (error: unknown) {
        logger.error('pr:cli-refresh-status failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle('pr:gh-status', async (): Promise<IPCResponse<GhCliStatus>> => {
    try {
      return { success: true, data: await getCliStatus('github', 'github.com') };
    } catch (error: unknown) {
      logger.error('pr:gh-status failed', error);
      return errorResponse(error);
    }
  });

  safeHandle('pr:gh-refresh-status', async (): Promise<IPCResponse<GhCliStatus>> => {
    try {
      ghCliDetector.clearCache();
      const status = await ghCliDetector.getStatus();
      return { success: true, data: status };
    } catch (error: unknown) {
      logger.error('pr:gh-refresh-status failed', error);
      return errorResponse(error);
    }
  });

  // ----- gh account selection (per-project) ------------------

  safeHandle(
    'pr:gh-accounts',
    async (): Promise<IPCResponse<Array<{ login: string; host: string; active: boolean }>>> => {
      try {
        const accounts = await ghCliDetector.listAccounts();
        return { success: true, data: accounts };
      } catch (error: unknown) {
        logger.error('pr:gh-accounts failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:get-account-config',
    async (
      _event,
      workspacePath?: string,
    ): Promise<
      IPCResponse<{ defaultAccount: string | null; override: string | null; effective: string | null }>
    > => {
      try {
        return {
          success: true,
          data: {
            defaultAccount: getPrReviewDefaultGhAccount() ?? null,
            override: workspacePath ? getPrReviewGhAccountOverride(workspacePath) ?? null : null,
            effective: getEffectiveGhAccount(workspacePath) ?? null,
          },
        };
      } catch (error: unknown) {
        logger.error('pr:get-account-config failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:set-default-account',
    async (_event, login: string | null): Promise<IPCResponse<{ ok: boolean }>> => {
      try {
        setPrReviewDefaultGhAccount(login ?? undefined);
        return { success: true, data: { ok: true } };
      } catch (error: unknown) {
        logger.error('pr:set-default-account failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:set-account-override',
    async (
      _event,
      workspacePath: string,
      login: string | null,
    ): Promise<IPCResponse<{ ok: boolean }>> => {
      if (!workspacePath) {
        return { success: false, error: 'workspacePath required' };
      }
      try {
        savePrReviewGhAccountOverride(workspacePath, login ?? undefined);
        return { success: true, data: { ok: true } };
      } catch (error: unknown) {
        logger.error('pr:set-account-override failed', error);
        return errorResponse(error);
      }
    },
  );

  // ----- Source-host resolution ------------------------------

  safeHandle(
    'pr:detect-remote',
    async (_event, workspacePath: string): Promise<IPCResponse<SourceHostResolution>> => {
      if (!workspacePath) {
        return { success: false, error: 'workspacePath required' };
      }
      try {
        // Never probes: unresolved hosts spawn nothing until the panel opens.
        return { success: true, data: await getProviderRegistry().resolve(workspacePath) };
      } catch (error: unknown) {
        logger.error('pr:detect-remote failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'source-host:resolve',
    async (
      _event,
      workspacePath: string,
      opts?: { probe?: boolean; refresh?: boolean },
    ): Promise<IPCResponse<SourceHostResolution>> => {
      if (!workspacePath) {
        return { success: false, error: 'workspacePath required' };
      }
      try {
        const data = await getProviderRegistry().resolve(workspacePath, {
          probe: opts?.probe === true,
          refresh: opts?.refresh === true,
        });
        return { success: true, data };
      } catch (error: unknown) {
        logger.error('source-host:resolve failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'source-host:get-override',
    async (_event, workspacePath: string): Promise<IPCResponse<SourceHostOverride | null>> => {
      if (!workspacePath) {
        return { success: false, error: 'workspacePath required' };
      }
      try {
        return { success: true, data: getSourceHostOverride(workspacePath) ?? null };
      } catch (error: unknown) {
        logger.error('source-host:get-override failed', error);
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'source-host:set-override',
    async (_event, workspacePath: string, value: unknown): Promise<IPCResponse<{ ok: boolean }>> => {
      if (!workspacePath) {
        return { success: false, error: 'workspacePath required' };
      }
      try {
        assertSourceHostOverride(value);
        setSourceHostOverride(workspacePath, value);
        return { success: true, data: { ok: true } };
      } catch (error: unknown) {
        logger.error('source-host:set-override failed', error);
        return errorResponse(error);
      }
    },
  );

  // ----- PR fetch via `gh api` ---------------------------------

  safeHandle(
    'pr:list',
    async (
      _event,
      workspaceId: string,
      repo: RepoRef,
      filters: ListFilters = {},
    ): Promise<IPCResponse<ChangeRequestRow[]>> => {
      if (!workspaceId) {
        return { success: false, error: 'workspaceId and repo required' };
      }
      try {
        assertRepoRef(repo);
        const rows = await providerFor(repo).listPullRequests(workspaceId, repo, filters);
        return { success: true, data: rows };
      } catch (error: unknown) {
        logger.error('pr:list failed', { repo, error });
        return sourceHostErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:get',
    async (
      _event,
      workspaceId: string,
      repo: RepoRef,
      number: number,
    ): Promise<IPCResponse<ChangeRequestRow>> => {
      if (!workspaceId || !number) {
        return { success: false, error: 'workspaceId, repo, number required' };
      }
      try {
        assertRepoRef(repo);
        const row = await providerFor(repo).getPullRequest(workspaceId, repo, number);
        return { success: true, data: row };
      } catch (error: unknown) {
        logger.error('pr:get failed', { repo, number, error });
        return sourceHostErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:files',
    async (
      _event,
      workspaceId: string,
      repo: RepoRef,
      number: number,
    ): Promise<IPCResponse<ChangeRequestFileRow[]>> => {
      if (!workspaceId || !number) {
        return { success: false, error: 'workspaceId, repo, number required' };
      }
      try {
        assertRepoRef(repo);
        const files = await providerFor(repo).getPullRequestFiles(workspaceId, repo, number);
        return { success: true, data: files };
      } catch (error: unknown) {
        logger.error('pr:files failed', { repo, number, error });
        return sourceHostErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:file-contents',
    async (
      _event,
      workspaceId: string,
      repo: RepoRef,
      ref: string,
      path: string,
    ): Promise<IPCResponse<{ content: string }>> => {
      if (!workspaceId || !ref || !path) {
        return { success: false, error: 'workspaceId, repo, ref, path required' };
      }
      try {
        assertRepoRef(repo);
        const content = await providerFor(repo).getFileContents(workspaceId, repo, ref, path);
        return { success: true, data: { content } };
      } catch (error: unknown) {
        logger.error('pr:file-contents failed', { repo, ref, path, error });
        return sourceHostErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:commits',
    async (
      _event,
      workspaceId: string,
      repo: RepoRef,
      number: number,
    ): Promise<IPCResponse<ChangeRequestCommitRow[]>> => {
      if (!workspaceId || !number) {
        return { success: false, error: 'workspaceId, repo, number required' };
      }
      try {
        assertRepoRef(repo);
        const commits = await providerFor(repo).getPullRequestCommits(workspaceId, repo, number);
        return { success: true, data: commits };
      } catch (error: unknown) {
        logger.error('pr:commits failed', { repo, number, error });
        return sourceHostErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:checks',
    async (
      _event,
      workspaceId: string,
      repo: RepoRef,
      number: number,
    ): Promise<IPCResponse<ChangeRequestCheckRow[]>> => {
      if (!workspaceId || !number) {
        return { success: false, error: 'workspaceId, repo, number required' };
      }
      try {
        assertRepoRef(repo);
        const checks = await providerFor(repo).getPullRequestChecks(workspaceId, repo, number);
        return { success: true, data: checks };
      } catch (error: unknown) {
        logger.error('pr:checks failed', { repo, number, error });
        return sourceHostErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:conversation',
    async (
      _event,
      workspaceId: string,
      repo: RepoRef,
      number: number,
      noCache = false,
    ): Promise<IPCResponse<TimelineEntry[]>> => {
      if (!workspaceId || !number) {
        return { success: false, error: 'workspaceId, repo, number required' };
      }
      try {
        assertRepoRef(repo);
        const timeline = await providerFor(repo).getConversation(workspaceId, repo, number, { noCache });
        return { success: true, data: timeline };
      } catch (error: unknown) {
        logger.error('pr:conversation failed', { repo, number, error });
        return sourceHostErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:review-threads',
    async (
      _event,
      workspaceId: string,
      repo: RepoRef,
      number: number,
    ): Promise<IPCResponse<ReviewThreadsResult>> => {
      if (!workspaceId || !number) {
        return { success: false, error: 'workspaceId, repo, number required' };
      }
      try {
        assertRepoRef(repo);
        const data = await providerFor(repo).getReviewThreads(workspaceId, repo, number);
        return { success: true, data };
      } catch (error: unknown) {
        logger.error('pr:review-threads failed', { repo, number, error });
        return sourceHostErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:refresh',
    async (
      _event,
      workspaceId: string,
      repo: RepoRef,
      number?: number,
    ): Promise<IPCResponse<{ fetchedAt: number }>> => {
      if (!workspaceId) {
        return { success: false, error: 'workspaceId and repo required' };
      }
      try {
        assertRepoRef(repo);
        const service = providerFor(repo);
        if (number) {
          await service.getPullRequest(workspaceId, repo, number);
        } else {
          await service.listPullRequests(workspaceId, repo, { state: 'open' });
        }
        return { success: true, data: { fetchedAt: Date.now() } };
      } catch (error: unknown) {
        logger.error('pr:refresh failed', { repo, number, error });
        return sourceHostErrorResponse(error);
      }
    },
  );

  // ----- Review / merge actions + access control ------------

  safeHandle(
    'pr:permissions',
    async (
      _event,
      workspaceId: string,
      repo: RepoRef,
      number: number,
    ): Promise<IPCResponse<PrPermissions>> => {
      if (!workspaceId || !number) {
        return { success: false, error: 'workspaceId, repo, number required' };
      }
      try {
        assertRepoRef(repo);
        const service = providerFor(repo);
        const caps = await service.getRepoCapabilities(workspaceId, repo);

        // Read PR state from cache; fall back to a fetch if not cached yet.
        let pr = await getStore().getByNumber(workspaceId, cacheRemoteKey(repo), number);
        if (!pr) {
          pr = await service.getPullRequest(workspaceId, repo, number);
        }
        const mergeableState = mergeableStateOf(pr.raw);
        const mergeable =
          pr.mergeable === 'mergeable' ? true : pr.mergeable === 'conflicting' ? false : null;

        const data = computePrPermissions(caps, {
          state: pr.state,
          isDraft: pr.isDraft,
          authorLogin: pr.authorLogin,
          mergeable,
          mergeableState,
          viewerCanMerge: viewerCanMergeOf(repo.provider, pr.raw),
        });
        return { success: true, data };
      } catch (error: unknown) {
        logger.error('pr:permissions failed', { repo, number, error });
        return sourceHostErrorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:approve',
    async (
      _event,
      workspaceId: string,
      repo: RepoRef,
      number: number,
      body?: string,
    ): Promise<IPCResponse<{ ok: boolean }>> => {
      if (!workspaceId || !number) {
        return { success: false, error: 'workspaceId, repo, number required' };
      }
      try {
        assertRepoRef(repo);
        const service = providerFor(repo);
        await service.approvePullRequest(workspaceId, repo, number, body);
        // Refresh detail (cache-bypass) so the new review shows up; surface to
        // other windows.
        await service.getPullRequest(workspaceId, repo, number, { noCache: true });
        emitPrListUpdated(workspaceId, repo.path);
        return { success: true, data: { ok: true } };
      } catch (error: unknown) {
        logger.error('pr:approve failed', { repo, number, error });
        return sourceHostErrorResponse(error, { action: 'mutation', path: repo?.path ?? '' });
      }
    },
  );

  safeHandle(
    'pr:comment',
    async (
      _event,
      workspaceId: string,
      repo: RepoRef,
      number: number,
      body: string,
    ): Promise<IPCResponse<{ ok: boolean }>> => {
      if (!workspaceId || !number || !body?.trim()) {
        return { success: false, error: 'workspaceId, repo, number, body required' };
      }
      try {
        assertRepoRef(repo);
        const service = providerFor(repo);
        await service.commentOnPullRequest(workspaceId, repo, number, body.trim());
        emitPrListUpdated(workspaceId, repo.path);
        return { success: true, data: { ok: true } };
      } catch (error: unknown) {
        logger.error('pr:comment failed', { repo, number, error });
        return sourceHostErrorResponse(error, { action: 'mutation', path: repo?.path ?? '' });
      }
    },
  );

  safeHandle(
    'pr:merge',
    async (
      _event,
      workspaceId: string,
      repo: RepoRef,
      number: number,
      method: MergeMethod,
      commitTitle?: string,
      commitMessage?: string,
    ): Promise<IPCResponse<{ merged: boolean; sha: string | null }>> => {
      if (!workspaceId || !number || !method) {
        return { success: false, error: 'workspaceId, repo, number, method required' };
      }
      try {
        assertRepoRef(repo);
        const service = providerFor(repo);
        const result = await service.mergePullRequest(workspaceId, repo, number, method, {
          commitTitle,
          commitMessage,
        });
        // Re-fetch (cache-bypass) so the PR flips to merged in the cache + UI.
        await service.getPullRequest(workspaceId, repo, number, { noCache: true });
        emitPrListUpdated(workspaceId, repo.path);
        if (result.merged) {
          // Tracker lifecycle: prMergedStatus-role transition / merge comment
          // on referencing items. Best-effort — a tracker failure must not
          // turn a successful merge into an error.
          applyPrMergeToTrackers(workspaceId, repo.path, number).catch((err) => {
            logger.error('pr:merge tracker lifecycle failed', { repo, number, error: err });
          });
        }
        return { success: true, data: { merged: result.merged, sha: result.sha } };
      } catch (error: unknown) {
        logger.error('pr:merge failed', { repo, number, method, error });
        return sourceHostErrorResponse(error, { action: 'mutation', path: repo?.path ?? '' });
      }
    },
  );

  // ----- Worktree from PR --------------------------------------

  safeHandle(
    'pr:open-worktree',
    async (
      _event,
      workspacePath: string,
      repo: RepoRef,
      number: number,
    ): Promise<IPCResponse<Worktree>> => {
      if (!workspacePath || !number) {
        return { success: false, error: 'workspacePath, repo, number required' };
      }
      try {
        assertRepoRef(repo);
        const db = getDatabase();
        if (!db) {
          throw new Error('Database not initialized');
        }
        const worktreeStore = createWorktreeStore(db);
        const provider = providerFor(repo);

        // Idempotent: reuse an existing worktree bound to this PR if its dir
        // still exists on disk.
        const existing = await worktreeStore.findByPullRequest(workspacePath, repo.path, number);
        if (existing && fs.existsSync(existing.path)) {
          logger.info('Reusing existing PR worktree', { id: existing.id, number });
          return { success: true, data: existing };
        }

        // Fetch the PR head into a unique local branch. Done in its own lock,
        // released before createWorktree acquires its own (avoids re-entrancy).
        const branchName = await gitOperationLock.withLock(
          workspacePath,
          'pr-fetch',
          async () => {
            const git = createGit(workspacePath);
            const local = await git.branchLocal();
            let candidate = `pr-${number}`;
            let suffix = 2;
            while (local.all.includes(candidate)) {
              candidate = `pr-${number}-${suffix}`;
              suffix += 1;
            }
            await git.fetch('origin', provider.fetchChangeRefspec(number, candidate));
            return candidate;
          },
        );

        // Create the worktree on a branch based off the fetched PR head, then
        // persist + start the ref watcher (mirrors worktree:create).
        const worktree = await gitWorktreeService.createWorktree(workspacePath, {
          name: `pr-${number}`,
          baseBranch: branchName,
        });
        await worktreeStore.create(worktree);
        gitRefWatcher.start(worktree.path, undefined, workspacePath).catch((err) => {
          logger.error('Failed to start GitRefWatcher for PR worktree:', err);
        });

        // Link the worktree to the PR for idempotency + future badge display.
        const cached = await getStore().getByNumber(workspacePath, cacheRemoteKey(repo), number);
        const prUrl = resolvePrUrl(cached, repo, number);
        await worktreeStore.linkPullRequest(worktree.id, {
          prNumber: number,
          // Persisted worktree linkage, not a cache: the renderer matches prRemote against repo.path.
          prRemote: repo.path,
          prUrl,
        });

        emitWorktreeListChanged(workspacePath);

        const linked = await worktreeStore.get(worktree.id);
        return { success: true, data: linked ?? worktree };
      } catch (error: unknown) {
        logger.error('pr:open-worktree failed', { repo, number, error });
        return sourceHostErrorResponse(error);
      }
    },
  );

  // ----- Poll scheduler ----------------------------------------

  safeHandle(
    'pr:start-polling',
    async (
      _event,
      workspacePath: string,
      workspaceId: string,
      repo: RepoRef,
    ): Promise<IPCResponse<{ started: boolean }>> => {
      if (!workspacePath || !workspaceId) {
        return { success: false, error: 'workspacePath, workspaceId, repo required' };
      }
      try {
        assertRepoRef(repo);
        getScheduler().start(workspacePath, workspaceId, repo);
        return { success: true, data: { started: true } };
      } catch (error: unknown) {
        logger.error('pr:start-polling failed', { workspacePath, repo, error });
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:stop-polling',
    async (_event, workspacePath: string): Promise<IPCResponse<{ stopped: boolean }>> => {
      if (!workspacePath) {
        return { success: false, error: 'workspacePath required' };
      }
      try {
        getScheduler().stop(workspacePath);
        return { success: true, data: { stopped: true } };
      } catch (error: unknown) {
        logger.error('pr:stop-polling failed', { workspacePath, error });
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:poll-now',
    async (_event, workspacePath: string): Promise<IPCResponse<{ ok: boolean }>> => {
      if (!workspacePath) {
        return { success: false, error: 'workspacePath required' };
      }
      try {
        await getScheduler().pollNow(workspacePath);
        return { success: true, data: { ok: true } };
      } catch (error: unknown) {
        logger.error('pr:poll-now failed', { workspacePath, error });
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:overlay-get-or-create',
    async (
      _event,
      workspacePath: string,
      input: Omit<GithubPrOverlayInput, 'workspacePath'>,
    ): Promise<IPCResponse<GithubPrOverlayResult>> => {
      if (!workspacePath || !input || typeof input !== 'object') {
        return { success: false, error: 'workspacePath and input required' };
      }
      try {
        const result = await getGithubPrOverlayService().getOrCreate({ ...input, workspacePath });
        return { success: true, data: result };
      } catch (error: unknown) {
        logger.error('pr:overlay-get-or-create failed', { workspacePath, error });
        return errorResponse(error);
      }
    },
  );

  safeHandle(
    'pr:find-review-sessions',
    async (
      _event,
      workspacePath: string,
      repo: RepoRef,
      number: number,
    ): Promise<IPCResponse<string[]>> => {
      if (!workspacePath || !number) {
        return { success: false, error: 'workspacePath, repo, number required' };
      }
      try {
        assertRepoRef(repo);
        const db = getDatabase();
        const ids = await findPrReviewSessionIds(db, db.getEngine(), workspacePath, repo.path.toLowerCase(), number);
        return { success: true, data: ids };
      } catch (error: unknown) {
        logger.error('pr:find-review-sessions failed', { workspacePath, repo, number, error });
        return errorResponse(error);
      }
    },
  );

  safeOn('pr:focus', (_event, payload: { workspacePath: string; focused: boolean } | undefined) => {
    if (!payload || typeof payload.workspacePath !== 'string') {
      logger.warn('pr:focus received invalid payload', { payload });
      return;
    }
    try {
      getScheduler().setFocus(payload.workspacePath, Boolean(payload.focused));
    } catch (error: unknown) {
      logger.warn('pr:focus failed', error);
    }
  });
}

/**
 * Tear down the poll scheduler. Called from main `app.on('will-quit', ...)`
 * to clear all timers before the process exits.
 */
export function stopPullRequestPollScheduler(): void {
  stopGithubPollScheduler();
}
