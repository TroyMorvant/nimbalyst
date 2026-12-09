/**
 * PullRequestMode — the GitHub panel.
 *
 * Despite the name (kept because the ContentMode is still `pr-review`, and
 * App.tsx holds this component's ref), this hosts *both* GitHub lists. It
 * mounts exactly ONE SourceHostPanelShell and swaps which list's slots that shell
 * renders, because the shell owns the pinned ChatSidebar: giving each list its
 * own shell would tear down the live chat session every time the segmented
 * control is used, which is the opposite of the point.
 *
 * Each list is a hook (usePullRequestPanel / useIssuePanel) that owns its own
 * poll lifecycle, filter vocabulary, selection, and actions and returns the
 * nodes plus chat wiring the shell needs. Both hooks run on every render —
 * hook order must not depend on which list is showing — and each is told
 * whether it is the visible one, so the hidden list neither fetches nor
 * publishes chat context.
 */

import type { JSX } from 'react';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  sourceHostAtom,
  resolvedRepo,
  prModeLayoutAtom,
  setPrModeLayoutAtom,
  prListAtom,
  initPrModeLayout,
  type GithubListKind,
} from '../../store/atoms/pullRequests';
import { githubIssueListAtom } from '../../store/atoms/githubIssues';
import { loadCliStatus, probeSourceHost } from '../../store/listeners/pullRequestListeners';
import { PROVIDER_UI, repoRefKey } from '../../../shared/sourceHost';
import { SourceHostPanelShell, type SourceHostPanelChatHandle } from './SourceHostPanelShell';
import { SourceHostListSwitcher } from './SourceHostListSwitcher';
import { usePullRequestPanel } from './usePullRequestPanel';
import { useIssuePanel } from './issues/useIssuePanel';

interface PullRequestModeProps {
  workspacePath: string;
  workspaceName: string;
  isActive: boolean;
  onFileOpen?: (filePath: string) => Promise<void> | void;
  onPanelStateChange?: (state: { chatCollapsed: boolean }) => void;
}

export interface PullRequestModeRef {
  toggleChatCollapsed: () => void;
  createNewChatSession: () => Promise<void>;
}

export const PullRequestMode = forwardRef<PullRequestModeRef, PullRequestModeProps>(function PullRequestMode({
  workspacePath,
  workspaceName,
  isActive,
  onFileOpen,
  onPanelStateChange,
}, ref): JSX.Element {
  const sourceHost = useAtomValue(sourceHostAtom);
  const layout = useAtomValue(prModeLayoutAtom);
  const setLayout = useSetAtom(setPrModeLayoutAtom);
  const prList = useAtomValue(prListAtom);
  const issueList = useAtomValue(githubIssueListAtom);

  const repo = resolvedRepo(sourceHost, workspacePath);
  const repoKey = repo ? repoRefKey(repo) : null;
  const status = sourceHost && sourceHost.workspacePath === workspacePath
    ? sourceHost.resolution.status
    : null;
  const unresolvedHost =
    sourceHost?.workspacePath === workspacePath && sourceHost.resolution.status === 'unresolved'
      ? sourceHost.resolution.host
      : null;
  const chatRef = useRef<SourceHostPanelChatHandle>(null);
  const activeList = layout.activeGithubList;

  // Load persisted layout when the workspace becomes known / changes. Runs
  // whether or not the workspace has a GitHub remote — it is the panel's
  // layout, not a list's.
  useEffect(() => {
    void initPrModeLayout(workspacePath);
  }, [workspacePath]);

  // The listener resolves the host without asking any CLI. An unknown host is
  // probed here, once per activation of the panel for this workspace, so no
  // `gh`/`glab` process runs until the user opens the panel.
  const probedWorkspaceRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isActive) {
      probedWorkspaceRef.current = null;
      return;
    }
    if (status !== 'unresolved' || probedWorkspaceRef.current === workspacePath) return;
    probedWorkspaceRef.current = workspacePath;
    void probeSourceHost(workspacePath);
  }, [isActive, status, workspacePath]);

  // CLI install/auth status for the onboarding state, fetched when the panel
  // is active with a resolved repo.
  useEffect(() => {
    if (!isActive || !repo) return;
    void loadCliStatus(workspacePath, repo);
    // repoKey stands in for repo, whose identity changes on every resolve.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive, workspacePath, repoKey]);

  const prSlots = usePullRequestPanel({
    workspacePath,
    repo,
    isActive,
    isVisible: activeList === 'prs',
    chatRef,
  });
  const issueSlots = useIssuePanel({
    workspacePath,
    repo,
    isActive,
    isVisible: activeList === 'issues',
    chatRef,
  });
  const slots = activeList === 'issues' ? issueSlots : prSlots;

  const handleSwitchList = useCallback(
    (kind: GithubListKind) => setLayout({ activeGithubList: kind }),
    [setLayout],
  );

  // The public ref surface delegates to the shell's chat rail; `chatRef` is
  // stable, so this handle never has to be rebuilt.
  useImperativeHandle(ref, () => ({
    toggleChatCollapsed: () => chatRef.current?.toggleCollapsed(),
    createNewChatSession: async () => {
      await chatRef.current?.createNewSession();
    },
  }), []);

  // NOTE: every hook above must run unconditionally — this early return is the
  // only branch in the component, so switching to a project without a GitHub
  // remote must not change the hook count, or React throws "Rendered fewer
  // hooks than expected". The shell stays mounted either way, so the panel's
  // collapse state keeps reporting while there is nothing to list.
  if (!repo) {
    return (
      <SourceHostPanelShell
        ref={chatRef}
        workspacePath={workspacePath}
        isActive={isActive}
        onPanelStateChange={onPanelStateChange}
        placeholder={
          <div className="pr-review-placeholder flex flex-1 items-center justify-center text-nim-muted text-sm">
            {unresolvedHost
              ? `Could not determine the source host for ${unresolvedHost}.`
              : `No source host remote detected for ${workspaceName}.`}
          </div>
        }
      />
    );
  }

  return (
    <SourceHostPanelShell
      ref={chatRef}
      workspacePath={workspacePath}
      isActive={isActive}
      listHeader={
        <SourceHostListSwitcher
          active={activeList}
          onChange={handleSwitchList}
          prCount={prList.length}
          issueCount={issueList.length}
          ui={PROVIDER_UI[repo.provider]}
        />
      }
      sidebar={slots.sidebar}
      list={slots.list}
      detail={slots.detail}
      documentContext={slots.documentContext}
      getDocumentContext={slots.getDocumentContext}
      onFileOpen={onFileOpen}
      selectionKey={slots.selectionKey}
      selectionSessions={slots.selectionSessions}
      onPanelStateChange={onPanelStateChange}
    />
  );
});

PullRequestMode.displayName = 'PullRequestMode';
