/**
 * PullRequestPollScheduler - background polling for the PR review panel.
 *
 * Single process-wide singleton that owns one timer per workspace, polling the
 * `RepoRef` it was last started with. Cadence is:
 *
 *   * 60s when the workspace is in the foreground set (PR review panel is
 *     mounted and the window has focus)
 *   * 5min otherwise
 *
 * The scheduler holds no PR rows in memory — it writes to the stores through
 * the repo's source-host provider and then broadcasts `pr:list-updated` so the renderer
 * re-reads from cache. State is restart-safe by construction.
 *
 * Cadence transitions (foreground <-> background) re-plan the timer
 * immediately.
 *
 * The provider is the only thing that knows how to talk to the host; we never
 * invoke `gh` directly here.
 */

import { BrowserWindow } from 'electron';
import log from 'electron-log/main';
import { repoRefKey, type ProviderId, type RepoRef } from '../../shared/sourceHost';
import type { SourceHostProvider } from './sourceHost/SourceHostProvider';

const logger = log.scope('PullRequestPollScheduler');

const FOREGROUND_INTERVAL_MS = 60_000;
const BACKGROUND_INTERVAL_MS = 5 * 60_000;
const ISSUE_FOREGROUND_INTERVAL_MS = 5 * 60_000;
const ISSUE_BACKGROUND_INTERVAL_MS = 15 * 60_000;

type PollProvider = Pick<
  SourceHostProvider,
  'listPullRequests' | 'listIssues' | 'getIssuePollCursor' | 'setIssuePollCursor'
>;

export type PollProviderLookup = (provider: ProviderId) => PollProvider;

interface WorkspaceEntry {
  workspaceId: string;
  repo: RepoRef;
  timer: NodeJS.Timeout;
  intervalMs: number;
  inFlight: boolean;
  lastIssuePollAt: number | null;
  lastSuccessfulIssuePollAt: number | null;
  issueCursorLoaded: boolean;
}

export class PullRequestPollScheduler {
  private readonly entries = new Map<string, WorkspaceEntry>();
  private readonly foregroundWorkspaces = new Set<string>();
  private stopped = false;

  constructor(private readonly getProvider: PollProviderLookup) {}

  /**
   * Start polling a workspace for a given repo. If the workspace is already
   * tracked, the repo is updated (keyed by `repoRefKey`) and the timer is left
   * alone.
   */
  start(workspacePath: string, workspaceId: string, repo: RepoRef): void {
    if (this.stopped) {
      logger.warn('Ignoring start() on stopped scheduler', { workspacePath });
      return;
    }

    const existing = this.entries.get(workspacePath);
    if (existing) {
      if (repoRefKey(existing.repo) === repoRefKey(repo)) {
        return;
      }
      // Repo changed — re-arm with the new repo.
      existing.repo = repo;
      existing.workspaceId = workspaceId;
      existing.lastIssuePollAt = null;
      existing.lastSuccessfulIssuePollAt = null;
      existing.issueCursorLoaded = false;
      return;
    }

    const intervalMs = this.intervalFor(workspacePath);
    const timer = setInterval(() => {
      void this.tick(workspacePath);
    }, intervalMs);

    this.entries.set(workspacePath, {
      workspaceId,
      repo,
      timer,
      intervalMs,
      inFlight: false,
      lastIssuePollAt: null,
      lastSuccessfulIssuePollAt: null,
      issueCursorLoaded: false,
    });

    logger.info('Started polling', { workspacePath, repo: repoRefKey(repo), intervalMs });
  }

  stop(workspacePath: string): void {
    const entry = this.entries.get(workspacePath);
    if (!entry) return;
    clearInterval(entry.timer);
    this.entries.delete(workspacePath);
    logger.info('Stopped polling', { workspacePath });
  }

  stopAll(): void {
    this.stopped = true;
    for (const [workspacePath, entry] of this.entries) {
      clearInterval(entry.timer);
      logger.info('Stopped polling (shutdown)', { workspacePath });
    }
    this.entries.clear();
    this.foregroundWorkspaces.clear();
  }

  /**
   * Mark a workspace as foreground or background. Re-plans the timer if the
   * cadence changes.
   */
  setFocus(workspacePath: string, focused: boolean): void {
    if (focused) {
      this.foregroundWorkspaces.add(workspacePath);
    } else {
      this.foregroundWorkspaces.delete(workspacePath);
    }

    const entry = this.entries.get(workspacePath);
    if (!entry) return;

    const desired = this.intervalFor(workspacePath);
    if (desired === entry.intervalMs) return;

    clearInterval(entry.timer);
    entry.intervalMs = desired;
    entry.timer = setInterval(() => {
      void this.tick(workspacePath);
    }, desired);
    logger.info('Re-planned poll cadence', { workspacePath, intervalMs: desired });
  }

  /**
   * Trigger an immediate one-shot poll for a workspace, in addition to its
   * scheduled cadence. Used when the PR mode first opens so the user doesn't
   * stare at a blank list while waiting for the next tick.
   */
  async pollNow(workspacePath: string): Promise<void> {
    const entry = this.entries.get(workspacePath);
    if (!entry) return;
    await this.runOnce(workspacePath, entry, true);
  }

  private intervalFor(workspacePath: string): number {
    return this.foregroundWorkspaces.has(workspacePath)
      ? FOREGROUND_INTERVAL_MS
      : BACKGROUND_INTERVAL_MS;
  }

  private async tick(workspacePath: string): Promise<void> {
    const entry = this.entries.get(workspacePath);
    if (!entry || this.stopped) return;
    await this.runOnce(workspacePath, entry);
  }

  private async runOnce(
    workspacePath: string,
    entry: WorkspaceEntry,
    forceIssues = false,
  ): Promise<void> {
    if (entry.inFlight) {
      // A previous tick is still running — skip rather than queue.
      return;
    }
    if (BrowserWindow.getAllWindows().length === 0) {
      // No windows means no consumer; skip the poll.
      return;
    }

    const repo = entry.repo;
    let provider: PollProvider;
    try {
      provider = this.getProvider(repo.provider);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'unknown';
      logger.warn('No source-host provider for poll', { workspacePath, repo: repoRefKey(repo), message });
      return;
    }

    entry.inFlight = true;
    try {
      try {
        await provider.listPullRequests(entry.workspaceId, repo, { state: 'open' });
        this.broadcastListUpdated('pr:list-updated', workspacePath, repo.path);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'unknown';
        logger.warn('Poll tick failed', { workspacePath, repo: repoRefKey(repo), message });
      }

      const now = Date.now();
      const issueInterval = this.foregroundWorkspaces.has(workspacePath)
        ? ISSUE_FOREGROUND_INTERVAL_MS
        : ISSUE_BACKGROUND_INTERVAL_MS;
      const issuePollDue =
        forceIssues ||
        entry.lastIssuePollAt == null ||
        now - entry.lastIssuePollAt >= issueInterval;
      if (issuePollDue) {
        entry.lastIssuePollAt = now;
        try {
          if (!entry.issueCursorLoaded) {
            entry.lastSuccessfulIssuePollAt = await provider.getIssuePollCursor(entry.workspaceId, repo);
            entry.issueCursorLoaded = true;
          }
          await provider.listIssues(entry.workspaceId, repo, {
            state: 'all',
            ...(entry.lastSuccessfulIssuePollAt == null
              ? {}
              : { since: new Date(entry.lastSuccessfulIssuePollAt).toISOString() }),
          });
          await provider.setIssuePollCursor(entry.workspaceId, repo, now);
          entry.lastSuccessfulIssuePollAt = now;
          this.broadcastListUpdated('issue:list-updated', workspacePath, repo.path);
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : 'unknown';
          logger.warn('Issue poll tick failed', {
            workspacePath,
            repo: repoRefKey(repo),
            message,
          });
        }
      }
    } finally {
      entry.inFlight = false;
    }
  }

  private broadcastListUpdated(
    channel: 'pr:list-updated' | 'issue:list-updated',
    workspacePath: string,
    remote: string,
  ): void {
    const windows = BrowserWindow.getAllWindows();
    for (const win of windows) {
      if (!win.isDestroyed()) {
        win.webContents.send(channel, { workspacePath, remote });
      }
    }
  }
}

let instance: PullRequestPollScheduler | null = null;

export function initPullRequestPollScheduler(getProvider: PollProviderLookup): PullRequestPollScheduler {
  if (instance) return instance;
  instance = new PullRequestPollScheduler(getProvider);
  return instance;
}

export function getPullRequestPollScheduler(): PullRequestPollScheduler | null {
  return instance;
}
