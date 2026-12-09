import { atom } from 'jotai';
import type {
  HostedIssueCommentRow,
  HostedIssueEventRow,
  HostedIssueRow,
} from '../../services/RendererGithubIssueService';

export const githubIssueListAtom = atom<HostedIssueRow[]>([]);
export const githubIssueListLoadingAtom = atom(false);
export const githubIssueListErrorAtom = atom<string | null>(null);

export const githubIssueDetailAtom = atom<HostedIssueRow | null>(null);
export const githubIssueCommentsAtom = atom<HostedIssueCommentRow[]>([]);
export const githubIssueTimelineAtom = atom<HostedIssueEventRow[]>([]);
export const githubIssueDetailLoadingAtom = atom(false);
export const githubIssueDetailErrorAtom = atom<string | null>(null);

export interface GithubIssueListUpdated {
  version: number;
  payload: { workspacePath: string; remote: string };
}

/** Debounced request atom; consumers skip its initial null value and re-read the cache. */
export const githubIssueListUpdatedAtom = atom<GithubIssueListUpdated | null>(null);
