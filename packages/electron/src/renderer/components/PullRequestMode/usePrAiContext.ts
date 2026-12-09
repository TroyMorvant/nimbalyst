import { useMemo } from 'react';
import type { RepoRef } from '../../../shared/sourceHost';
import type { ChangeRequestRow } from '../../services/RendererPullRequestService';
import { buildPrContextItem, prContextPath } from './prFormat';
import {
  useSourceHostPanelAiContext,
  type SourceHostPanelAiContext,
} from './useSourceHostPanelAiContext';

export type PrAiContext = SourceHostPanelAiContext;

/**
 * Publish the visible PR through the editor-context store using a synthetic
 * path, keeping the chat chip scoped to PR mode and clearing it while hidden.
 */
export function usePrAiContext(
  repo: RepoRef | null,
  selectedPr: ChangeRequestRow | null,
  isActive: boolean,
): PrAiContext {
  const path = isActive && repo && selectedPr
    ? prContextPath(repo.path, selectedPr.number)
    : '';
  const item = useMemo(
    () => repo && selectedPr ? buildPrContextItem(repo, selectedPr) : null,
    [repo, selectedPr],
  );

  return useSourceHostPanelAiContext(path, item, 'pull-request');
}
