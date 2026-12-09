import type { ProviderId, RepoRef } from '../../../shared/sourceHost';
import type {
  ChangeRequestCheckRow,
  ChangeRequestCommitRow,
  ChangeRequestFileRow,
  ChangeRequestRow,
} from '../PullRequestsStore';
import type {
  HostedIssueCommentRow,
  HostedIssueEventRow,
  HostedIssueRow,
} from '../GithubIssuesStore';
import type {
  ListFilters,
  MergeMethod,
  MergeResult,
  RepoCapabilities,
  ReviewThreadsResult,
  TimelineEntry,
} from '../GhApiService';
import type { GithubIssueListOptions } from '../GhApiService.issues';

/**
 * A source-host backend (GitHub, GitLab). Method names mirror the original
 * GitHub service for this milestone; `repo` carries the provider, API host,
 * and project path so one provider instance serves every host it supports.
 */
export interface SourceHostProvider {
  readonly id: ProviderId;

  /** The git fetch refspec that brings change `number` into `localBranch`. */
  fetchChangeRefspec(number: number, localBranch: string): string;

  listPullRequests(workspaceId: string, repo: RepoRef, filters?: ListFilters): Promise<ChangeRequestRow[]>;
  getPullRequest(
    workspaceId: string,
    repo: RepoRef,
    number: number,
    options?: { noCache?: boolean },
  ): Promise<ChangeRequestRow>;
  getPullRequestFiles(workspaceId: string, repo: RepoRef, number: number): Promise<ChangeRequestFileRow[]>;
  getPullRequestCommits(workspaceId: string, repo: RepoRef, number: number): Promise<ChangeRequestCommitRow[]>;
  getPullRequestChecks(workspaceId: string, repo: RepoRef, number: number): Promise<ChangeRequestCheckRow[]>;
  getConversation(
    workspaceId: string,
    repo: RepoRef,
    number: number,
    options?: { noCache?: boolean },
  ): Promise<TimelineEntry[]>;
  getFileContents(workspaceId: string, repo: RepoRef, ref: string, path: string): Promise<string>;
  getViewerLogin(workspaceId: string, repo: RepoRef): Promise<string | null>;
  getRepoCapabilities(workspaceId: string, repo: RepoRef): Promise<RepoCapabilities>;
  approvePullRequest(workspaceId: string, repo: RepoRef, number: number, body?: string): Promise<void>;
  commentOnPullRequest(workspaceId: string, repo: RepoRef, number: number, body: string): Promise<void>;
  mergePullRequest(
    workspaceId: string,
    repo: RepoRef,
    number: number,
    method: MergeMethod,
    opts?: { commitTitle?: string; commitMessage?: string },
  ): Promise<MergeResult>;
  getReviewThreads(workspaceId: string, repo: RepoRef, number: number): Promise<ReviewThreadsResult>;

  listIssues(workspacePath: string, repo: RepoRef, options?: GithubIssueListOptions): Promise<HostedIssueRow[]>;
  getIssue(workspacePath: string, repo: RepoRef, number: number): Promise<HostedIssueRow>;
  getIssueComments(workspacePath: string, repo: RepoRef, number: number): Promise<HostedIssueCommentRow[]>;
  getIssueTimeline(workspacePath: string, repo: RepoRef, number: number): Promise<HostedIssueEventRow[]>;
  commentOnIssue(workspacePath: string, repo: RepoRef, number: number, body: string): Promise<HostedIssueCommentRow>;
  setIssueState(
    workspacePath: string,
    repo: RepoRef,
    number: number,
    state: 'open' | 'closed',
  ): Promise<HostedIssueRow>;
  getIssuePollCursor(workspacePath: string, repo: RepoRef): Promise<number | null>;
  setIssuePollCursor(workspacePath: string, repo: RepoRef, cursor: number): Promise<void>;
}
