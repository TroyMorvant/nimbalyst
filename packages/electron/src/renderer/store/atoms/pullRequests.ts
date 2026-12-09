/**
 * Pull request review panel atoms.
 *
 * Populated by store/listeners/pullRequestListeners.ts. Components read from
 * these atoms and never subscribe to IPC directly (see IPC_LISTENERS.md).
 */

import { atom } from 'jotai';
import { store } from '@nimbalyst/runtime/store';
import type {
  ChangeRequestRow,
} from '../../services/RendererPullRequestService';
import type { GhCliStatus } from '../../services/RendererGhCliService';
import {
  PROVIDER_UI,
  type ProviderId,
  type ProviderUiLabels,
  type RepoRef,
  type SourceHostResolution,
} from '../../../shared/sourceHost';

/**
 * Latest CLI install/auth status for the active workspace's resolved repo,
 * fetched when the panel becomes active and updated by `pr:gh-status-changed`.
 * `null` means "not yet known".
 */
export const ghCliStatusAtom = atom<GhCliStatus | null>(null);

/**
 * The source host (GitHub, GitLab, or an unknown host) of the active
 * workspace's remote, published by pullRequestListeners. `null` means not yet
 * known or no workspace.
 *
 * Carries `workspacePath` so consumers can verify it belongs to the
 * currently-active workspace before acting on it (multi-project rail switches
 * the active workspace without unmounting).
 *
 * `unresolved` means the remote's host is not a known provider and no CLI has
 * been asked about it yet (or none is logged in there); the panel probes when
 * it opens. `none` means no remote, or an explicit per-project override.
 */
export interface SourceHostInfo {
  workspacePath: string;
  resolution: SourceHostResolution;
}

export const sourceHostAtom = atom<SourceHostInfo | null>(null);

/** The resolved repo for `workspacePath`, or null when unresolved, none, or stale. */
export function resolvedRepo(info: SourceHostInfo | null, workspacePath: string): RepoRef | null {
  if (!info || info.workspacePath !== workspacePath) return null;
  return info.resolution.status === 'resolved' ? info.resolution.repo : null;
}

/**
 * Provider labels for `workspacePath`. A workspace whose host is not resolved
 * (unresolved, none, or not yet known) keeps today's GitHub labels.
 */
export function providerUiFor(info: SourceHostInfo | null, workspacePath: string | null): ProviderUiLabels {
  const repo = workspacePath ? resolvedRepo(info, workspacePath) : null;
  return PROVIDER_UI[repo?.provider ?? 'github'];
}

/**
 * Whether project settings show the `gh` account section. It shows unless the
 * project is known not to be GitHub: a saved override of GitLab or None, or a
 * remote that resolves to GitLab. Unresolved hosts (GitHub Enterprise, SSH
 * aliases) and a not-yet-known resolution keep it.
 */
export function shouldShowGhAccountSection(
  override: { provider: ProviderId | 'none' } | null,
  resolution: SourceHostResolution | null,
): boolean {
  if (override?.provider === 'gitlab' || override?.provider === 'none') return false;
  if (resolution?.status === 'resolved' && resolution.repo.provider === 'gitlab') return false;
  return true;
}

/**
 * The remote's project path for `workspacePath` whether or not its provider is
 * resolved, or null when there is no remote or the info is stale. Cache rows
 * and tracker references are keyed by this path.
 */
export function sourceHostPath(info: SourceHostInfo | null, workspacePath: string): string | null {
  if (!info || info.workspacePath !== workspacePath) return null;
  const { resolution } = info;
  if (resolution.status === 'resolved') return resolution.repo.path;
  if (resolution.status === 'unresolved') return resolution.path;
  return null;
}

/**
 * Cached PR list for the active workspace. Replaced wholesale by the mode
 * component after each `pr:list` fetch / `pr:list-updated` broadcast.
 */
export const prListAtom = atom<ChangeRequestRow[]>([]);

export const prListLoadingAtom = atom<boolean>(false);
export const prListErrorAtom = atom<string | null>(null);

/**
 * Request-atom for `pr:list-updated` broadcasts. The listener bumps `version`
 * and stores the payload; the mode component reacts (skip-initial-mount idiom)
 * to re-read the cache via `pr:list`.
 */
export interface PrListUpdated {
  version: number;
  payload: { workspacePath: string; remote: string };
}

export const prListUpdatedAtom = atom<PrListUpdated | null>(null);

// ============================================================
// PR Mode Layout (persisted to workspace state)
// ============================================================

/** Filter chips that can be toggled in the PR sidebar. */
export type PrFilterChip =
  | 'open'
  | 'closed'
  | 'awaiting-review'
  | 'created-by-me'
  | 'with-conflicts'
  | 'draft';

/** Sort keys for the PR list. */
export type PrSortKey = 'updated' | 'created' | 'number';

/** Detail-panel tabs. */
export type PrDetailTab = 'conversation' | 'files' | 'commits' | 'checks';

/** Files Changed tab display modes. */
export type PrFilesViewMode = 'full' | 'patch';

/** Diff orientation within the collapsed-diff (patch) stream. */
export type PrPatchDiffLayout = 'unified' | 'split';

export type GithubListKind = 'prs' | 'issues';

export interface PrModeLayout {
  /** Which GitHub resource list is visible in the shared panel shell. */
  activeGithubList: GithubListKind;
  /** Active filter chips. `open`/`closed` are mutually exclusive. */
  activeFilters: PrFilterChip[];
  /**
   * Active tracker-status filters. Values are workflow-status values of
   * tracker items referencing listed PRs (chips are derived dynamically from
   * the statuses actually present — no status vocabulary is hardcoded).
   */
  trackerStatusFilters: string[];
  /** Sort order for the list. */
  sortKey: PrSortKey;
  /** Currently selected PR id; retained independently when switching to Issues. */
  selectedItemId: string | null;
  /** Currently selected issue id; retained independently when switching to PRs. */
  selectedIssueItemId: string | null;
  /** Active tab in the detail panel. */
  activeDetailTab: PrDetailTab;
  /** Sidebar width in pixels. */
  sidebarWidth: number;
  /** Detail panel width in pixels. */
  detailPanelWidth: number;
  /** AI chat panel width in pixels. */
  chatWidth: number;
  /** Whether the AI chat panel is collapsed. */
  chatCollapsed: boolean;
  /** Files Changed display mode. */
  filesViewMode: PrFilesViewMode;
  /** Diff orientation within the collapsed-diff stream. */
  patchDiffLayout: PrPatchDiffLayout;
}

export function createDefaultPrModeLayout(): PrModeLayout {
  return {
    activeGithubList: 'prs',
    activeFilters: ['open'],
    trackerStatusFilters: [],
    sortKey: 'updated',
    selectedItemId: null,
    selectedIssueItemId: null,
    activeDetailTab: 'conversation',
    sidebarWidth: 220,
    detailPanelWidth: 460,
    chatWidth: 350,
    chatCollapsed: false,
    filesViewMode: 'full',
    patchDiffLayout: 'unified',
  };
}

export const prModeLayoutAtom = atom<PrModeLayout>(createDefaultPrModeLayout());

// Track workspace path for persistence (mirrors trackers.ts).
let currentWorkspacePath: string | null = null;
let modeLayoutPersistTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleModeLayoutPersist(workspacePath: string, layout: PrModeLayout): void {
  if (modeLayoutPersistTimer) clearTimeout(modeLayoutPersistTimer);
  modeLayoutPersistTimer = setTimeout(async () => {
    try {
      await window.electronAPI.invoke('workspace:update-state', workspacePath, {
        prModeLayout: layout,
      });
    } catch (err) {
      console.error('[pullRequests] Failed to persist mode layout:', err);
    }
  }, 300);
}

/**
 * Load the PR mode layout from persisted workspace state. Call when the
 * workspace path becomes known. Uses `??` defaults so older persisted state
 * (missing fields) loads safely.
 */
export async function initPrModeLayout(workspacePath: string): Promise<void> {
  currentWorkspacePath = workspacePath;
  try {
    const workspaceState = await window.electronAPI.invoke('workspace:get-state', workspacePath);
    const saved =
      workspaceState?.prModeLayout && typeof workspaceState.prModeLayout === 'object'
        ? workspaceState.prModeLayout
        : {};
    const defaults = createDefaultPrModeLayout();
    store.set(prModeLayoutAtom, {
      activeGithubList: saved.activeGithubList ?? defaults.activeGithubList,
      activeFilters: Array.isArray(saved.activeFilters)
        ? saved.activeFilters
        : defaults.activeFilters,
      trackerStatusFilters: Array.isArray(saved.trackerStatusFilters)
        ? saved.trackerStatusFilters
        : defaults.trackerStatusFilters,
      sortKey: saved.sortKey ?? defaults.sortKey,
      selectedItemId: saved.selectedItemId ?? defaults.selectedItemId,
      selectedIssueItemId: saved.selectedIssueItemId ?? defaults.selectedIssueItemId,
      activeDetailTab: saved.activeDetailTab ?? defaults.activeDetailTab,
      sidebarWidth: saved.sidebarWidth ?? defaults.sidebarWidth,
      detailPanelWidth: saved.detailPanelWidth ?? defaults.detailPanelWidth,
      chatWidth: saved.chatWidth ?? defaults.chatWidth,
      chatCollapsed: saved.chatCollapsed ?? defaults.chatCollapsed,
      filesViewMode: saved.filesViewMode ?? defaults.filesViewMode,
      patchDiffLayout: saved.patchDiffLayout ?? defaults.patchDiffLayout,
    });
  } catch (err) {
    console.error('[pullRequests] Failed to load mode layout:', err);
  }
}

/** Update PR mode layout with partial values and persist (debounced). */
export const setPrModeLayoutAtom = atom(
  null,
  (get, set, updates: Partial<PrModeLayout>) => {
    const next = { ...get(prModeLayoutAtom), ...updates };
    set(prModeLayoutAtom, next);
    if (currentWorkspacePath) {
      scheduleModeLayoutPersist(currentWorkspacePath, next);
    }
  },
);

// ============================================================
// Navigate-to-PR requests (the PR-view leg of the tracker/session triangle)
// ============================================================

/**
 * Pending "select this PR" request, written by the `nimbalyst:navigate-pr`
 * handler in App.tsx (which also switches to pr-review mode). PullRequestMode
 * resolves the number to a list row id — immediately when cached, or after
 * a poll when the PR isn't in the list yet — then clears the request.
 */
export interface PrNavigateRequest {
  remote: string;
  prNumber: number;
  version: number;
}

export const prNavigateRequestAtom = atom<PrNavigateRequest | null>(null);

let prNavigateVersion = 0;

/**
 * Jump to a PR in the PRs view. Mirrors navigateToTrackerReference(): safe to
 * call from anywhere in the renderer (tracker detail, session panels, tool
 * widgets) without importing mode-switching machinery.
 */
export function navigateToPullRequest(remote: string, prNumber: number): void {
  window.dispatchEvent(
    new CustomEvent('nimbalyst:navigate-pr', {
      detail: { remote, prNumber, version: ++prNavigateVersion },
    })
  );
}
