/**
 * Pull request review panel listeners.
 *
 * Centralized IPC subscriber that populates the PR atoms. Follows
 * IPC_LISTENERS.md — components never subscribe to IPC directly; this runs
 * once at startup and updates atoms.
 *
 * Responsibilities:
 *   * resolve the active workspace's source host without probing any CLI ->
 *     sourceHostAtom, re-running when the multi-project rail switches the
 *     active workspace
 *   * `pr:gh-status-changed` -> ghCliStatusAtom (cleared on a workspace switch)
 *   * `pr:list-updated` broadcast -> prListUpdatedAtom (request bump the list
 *     view reacts to)
 *
 * Nothing here spawns `gh`/`glab` at startup or on a project switch. The panel
 * calls `probeSourceHost` and `loadCliStatus` when it becomes active.
 *
 * Call initPullRequestListeners() once in App.tsx on mount.
 */

import { store } from '@nimbalyst/runtime/store';
import type { RepoRef } from '../../../shared/sourceHost';
import {
  ghCliStatusAtom,
  prListUpdatedAtom,
  resolvedRepo,
  sourceHostAtom,
} from '../atoms/pullRequests';
import { activeWorkspacePathAtom } from '../atoms/openProjects';
import { getGhCliService } from '../../services/RendererGhCliService';
import { getPullRequestService } from '../../services/RendererPullRequestService';

function isGithubDotCom(repo: RepoRef): boolean {
  return repo.provider === 'github' && repo.host.toLowerCase() === 'github.com';
}

/** True when `workspacePath` is still the active workspace. */
function isActiveWorkspace(workspacePath: string): boolean {
  return store.get(activeWorkspacePathAtom) === workspacePath;
}

/**
 * Resolve the workspace's source host, probing the CLIs when the host is not a
 * known provider. Called by the panel when it opens on an `unresolved`
 * workspace, and with `refresh: true` by Recheck so a cached failed probe is
 * retried. A late result for a workspace that is no longer active is dropped.
 */
export async function probeSourceHost(
  workspacePath: string,
  opts: { refresh?: boolean } = {},
): Promise<void> {
  try {
    const resolution = await getPullRequestService().resolveSourceHost(
      workspacePath,
      opts.refresh === true ? { probe: true, refresh: true } : { probe: true },
    );
    if (!isActiveWorkspace(workspacePath)) return;
    store.set(sourceHostAtom, { workspacePath, resolution });
  } catch (err) {
    console.error('[pullRequestListeners] Failed to probe the source host', err);
  }
}

/**
 * Re-run source-host detection (no probing) for `workspacePath` and publish it.
 * Called after the project's provider override changes. A result for a
 * workspace that is no longer active is dropped.
 */
export async function refreshSourceHost(workspacePath: string): Promise<void> {
  try {
    const resolution = await getPullRequestService().detectRemote(workspacePath);
    if (!isActiveWorkspace(workspacePath)) return;
    store.set(sourceHostAtom, { workspacePath, resolution });
  } catch (err) {
    console.error('[pullRequestListeners] Failed to refresh the source host', err);
  }
}

/**
 * Fill ghCliStatusAtom for the repo the panel is showing. Called by the panel
 * when it becomes active with a resolved repo. A late result for a repo that
 * is no longer the active workspace's is dropped.
 */
export async function loadCliStatus(workspacePath: string, repo: RepoRef): Promise<void> {
  let status;
  try {
    status = await getGhCliService().getStatusFor(repo.provider, repo.host);
  } catch {
    status = { installed: false, authed: false };
  }
  if (!isActiveWorkspace(workspacePath)) return;
  const current = resolvedRepo(store.get(sourceHostAtom), workspacePath);
  if (!current || current.provider !== repo.provider || current.host !== repo.host) return;
  store.set(ghCliStatusAtom, status);
}

export function initPullRequestListeners(): () => void {
  const cleanups: Array<() => void> = [];
  let disposed = false;
  let listUpdatedVersion = 0;

  const ghService = getGhCliService();
  const prService = getPullRequestService();

  // gh status changes (install / login transitions detected by the main
  // process cache eviction). The broadcast is github.com status, so a panel
  // showing another GitHub host re-asks for that host; a non-GitHub repo
  // ignores it.
  cleanups.push(ghService.onStatusChanged((status) => {
    if (disposed) return;
    const workspacePath = store.get(activeWorkspacePathAtom);
    const repo = workspacePath ? resolvedRepo(store.get(sourceHostAtom), workspacePath) : null;
    if (!repo || isGithubDotCom(repo)) {
      store.set(ghCliStatusAtom, status);
    } else if (repo.provider === 'github' && workspacePath) {
      void loadCliStatus(workspacePath, repo);
    }
  }));

  // pr:list-updated -> bump the request atom; the list view re-reads cache.
  cleanups.push(
    prService.onListUpdated((payload) => {
      if (disposed) return;
      listUpdatedVersion += 1;
      store.set(prListUpdatedAtom, { version: listUpdatedVersion, payload });
    }),
  );

  // Resolve a workspace's source host (never probing) and publish it.
  const detectSourceHostFor = async (workspacePath: string | null): Promise<void> => {
    if (!workspacePath) {
      store.set(sourceHostAtom, null);
      return;
    }
    try {
      const resolution = await prService.detectRemote(workspacePath);
      if (disposed) return;
      // Guard against a stale resolve after the user switched projects.
      if (!isActiveWorkspace(workspacePath)) return;
      store.set(sourceHostAtom, { workspacePath, resolution });
    } catch {
      if (disposed || !isActiveWorkspace(workspacePath)) return;
      store.set(sourceHostAtom, null);
    }
  };

  // Initial detection + re-detect on project switch.
  void detectSourceHostFor(store.get(activeWorkspacePathAtom));
  const unsubscribeActivePath = store.sub(activeWorkspacePathAtom, () => {
    if (disposed) return;
    // The cached CLI status belongs to the previous workspace's host. The panel
    // refills it for the new repo when it is active.
    store.set(ghCliStatusAtom, null);
    void detectSourceHostFor(store.get(activeWorkspacePathAtom));
  });
  cleanups.push(unsubscribeActivePath);

  return () => {
    disposed = true;
    cleanups.forEach((cleanup) => cleanup());
  };
}
