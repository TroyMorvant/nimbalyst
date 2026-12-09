import { useMemo } from 'react';
import type { RepoRef } from '../../../../shared/sourceHost';
import type { HostedIssueRow } from '../../../services/RendererGithubIssueService';
import {
  useSourceHostPanelAiContext,
  type SourceHostPanelAiContext,
} from '../useSourceHostPanelAiContext';
import { buildIssueContextItem, issueContextPath } from './issueFormat';

const EMPTY_LINKED_PRS: ReadonlyArray<number> = [];

/**
 * Publish the visible issue through the editor-context store using a synthetic
 * `issue://<remote>/<number>` path, so the chat chip is scoped to this panel
 * and cleared while it is hidden. Mirrors usePrAiContext.
 */
export function useIssueAiContext(
  repo: RepoRef | null,
  selectedIssue: HostedIssueRow | null,
  isActive: boolean,
  /** Must be referentially stable — a new array each render republishes the card. */
  linkedPrNumbers: ReadonlyArray<number> = EMPTY_LINKED_PRS,
): SourceHostPanelAiContext {
  const path = isActive && repo && selectedIssue
    ? issueContextPath(repo.path, selectedIssue.number)
    : '';
  const item = useMemo(
    () => (repo && selectedIssue
      ? buildIssueContextItem(repo, selectedIssue, linkedPrNumbers)
      : null),
    [repo, selectedIssue, linkedPrNumbers],
  );

  return useSourceHostPanelAiContext(path, item, 'github-issue');
}
