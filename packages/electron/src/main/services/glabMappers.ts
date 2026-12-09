/**
 * Pure mappers from GitLab REST payloads (as printed by `glab api`) to the
 * provider-neutral PR-cache rows. Field names follow
 * docs/superpowers/plans/2026-12-09-gitlab-api-facts.md.
 */

import { buildWebUrl, type RepoRef } from '../../shared/sourceHost';
import { hostedIssueCacheId, makeChangeRequestId } from './sourceHost/cacheKeys';
import type { HostedIssueCommentRow, HostedIssueEventRow, HostedIssueRow } from './GithubIssuesStore';
import type {
  ChangeRequestCheckRow,
  ChangeRequestCommitRow,
  ChangeRequestFileRow,
  ChangeRequestRow,
} from './PullRequestsStore';
import type { ReviewThread, TimelineEntry } from './GhApiService';

export interface GlabUser {
  id?: number;
  username?: string;
  avatar_url?: string | null;
}

export interface GlabPipelineRef {
  id: number;
  status?: string;
  sha?: string;
}

export interface GlabMergeRequest {
  iid: number;
  title: string;
  description?: string | null;
  state: 'opened' | 'closed' | 'merged' | 'locked' | string;
  draft?: boolean;
  work_in_progress?: boolean;
  author?: GlabUser | null;
  source_branch: string;
  target_branch: string;
  sha: string;
  has_conflicts?: boolean;
  detailed_merge_status?: string;
  user_notes_count?: number;
  reviewers?: GlabUser[];
  labels?: string[];
  web_url?: string;
  created_at: string;
  updated_at: string;
  /** Single-MR only. */
  changes_count?: string | null;
  /** Single-MR only. */
  head_pipeline?: GlabPipelineRef | null;
  /** Single-MR only. */
  diff_refs?: { base_sha?: string; head_sha?: string; start_sha?: string } | null;
}

export interface GlabDiff {
  old_path: string;
  new_path: string;
  new_file?: boolean;
  deleted_file?: boolean;
  renamed_file?: boolean;
  too_large?: boolean;
  diff?: string;
}

export interface GlabJob {
  id: number;
  name: string;
  stage: string;
  status: string;
  allow_failure?: boolean;
  web_url?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
}

export interface GlabCommit {
  id: string;
  message?: string;
  title?: string;
  author_name?: string | null;
  authored_date?: string | null;
}

export interface GlabNotePosition {
  new_path?: string | null;
  old_path?: string | null;
  new_line?: number | null;
  old_line?: number | null;
  head_sha?: string | null;
}

export interface GlabNote {
  id: number;
  body?: string;
  author?: GlabUser | null;
  created_at: string;
  system?: boolean;
  type?: 'DiffNote' | 'DiscussionNote' | null;
  position?: GlabNotePosition | null;
}

export interface GlabDiscussion {
  id: string;
  individual_note: boolean;
  resolvable?: boolean;
  resolved?: boolean;
  notes: GlabNote[];
}

function isoToMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

const PENDING_PIPELINE_STATUSES = new Set([
  'created',
  'waiting_for_resource',
  'preparing',
  'pending',
  'running',
  'scheduled',
  'manual',
]);

function mapCiStatus(status: string | undefined): ChangeRequestRow['ciStatus'] {
  if (status === 'success') return 'success';
  if (status === 'failed') return 'failure';
  if (status && PENDING_PIPELINE_STATUSES.has(status)) return 'pending';
  return null;
}

export function mapMergeRequestToRow(
  repo: RepoRef,
  workspaceId: string,
  mr: GlabMergeRequest,
  fetchedAt: number,
): ChangeRequestRow {
  const state: ChangeRequestRow['state'] =
    mr.state === 'opened' ? 'open' : mr.state === 'merged' ? 'merged' : 'closed';
  const mergeable: ChangeRequestRow['mergeable'] = mr.has_conflicts
    ? 'conflicting'
    : mr.detailed_merge_status === 'mergeable'
      ? 'mergeable'
      : 'unknown';
  return {
    id: makeChangeRequestId(repo, mr.iid),
    workspaceId,
    remote: repo.path,
    number: mr.iid,
    title: mr.title,
    body: mr.description ?? null,
    state,
    isDraft: mr.draft === true || mr.work_in_progress === true,
    authorLogin: mr.author?.username ?? null,
    authorAvatarUrl: mr.author?.avatar_url ?? null,
    headRef: mr.source_branch,
    headSha: mr.sha,
    baseRef: mr.target_branch,
    mergeable,
    commentsCount: mr.user_notes_count ?? 0,
    reviewCommentsCount: 0,
    additions: 0,
    deletions: 0,
    changedFiles: Number.parseInt(mr.changes_count ?? '', 10) || 0,
    ciStatus: mapCiStatus(mr.head_pipeline?.status),
    reviewers: (mr.reviewers ?? []).map((r) => ({ login: r.username ?? '', state: 'requested' })),
    labels: mr.labels ?? [],
    // Existing consumers open `raw.html_url`; GitLab calls it `web_url`.
    raw: { ...mr, html_url: mr.web_url },
    etag: null,
    createdAt: isoToMs(mr.created_at) ?? 0,
    updatedAt: isoToMs(mr.updated_at) ?? 0,
    fetchedAt,
  };
}

/**
 * Count added and removed lines in a unified diff. GitLab's `diff` starts at the
 * first `@@` hunk; any `---`/`+++` file header lines before it are skipped, while
 * hunk lines that happen to begin with `---` or `+++` still count.
 */
export function countDiffLines(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+')) additions++;
    else if (line.startsWith('-')) deletions++;
  }
  return { additions, deletions };
}

export function mapDiffToFileRow(prId: string, d: GlabDiff, fetchedAt: number): ChangeRequestFileRow {
  const status: ChangeRequestFileRow['status'] = d.new_file
    ? 'added'
    : d.deleted_file
      ? 'removed'
      : d.renamed_file
        ? 'renamed'
        : 'modified';
  const patch = d.too_large ? null : (d.diff ?? null);
  const { additions, deletions } = patch ? countDiffLines(patch) : { additions: 0, deletions: 0 };
  return {
    prId,
    path: d.new_path,
    status,
    additions,
    deletions,
    patch,
    previousPath: d.renamed_file ? d.old_path : null,
    fetchedAt,
  };
}

const QUEUED_JOB_STATUSES = new Set(['created', 'pending', 'waiting_for_resource', 'preparing', 'scheduled']);

export function mapJobToCheckRow(prId: string, job: GlabJob, fetchedAt: number): ChangeRequestCheckRow {
  const status: ChangeRequestCheckRow['status'] = QUEUED_JOB_STATUSES.has(job.status)
    ? 'queued'
    : job.status === 'running'
      ? 'in_progress'
      : 'completed';
  let conclusion: ChangeRequestCheckRow['conclusion'] = null;
  switch (job.status) {
    case 'success':
      conclusion = 'success';
      break;
    case 'failed':
      conclusion = job.allow_failure ? 'neutral' : 'failure';
      break;
    case 'canceled':
      conclusion = 'cancelled';
      break;
    case 'skipped':
      conclusion = 'skipped';
      break;
    case 'manual':
      conclusion = 'action_required';
      break;
  }
  return {
    prId,
    checkName: `${job.stage}: ${job.name}`,
    status,
    conclusion,
    detailsUrl: job.web_url ?? null,
    startedAt: isoToMs(job.started_at),
    completedAt: isoToMs(job.finished_at),
    fetchedAt,
  };
}

export function mapCommitToRow(prId: string, c: GlabCommit): ChangeRequestCommitRow {
  return {
    prId,
    sha: c.id,
    message: c.message ?? c.title ?? '',
    // GitLab commits carry no account username; GitHub falls back to the git author name too.
    authorLogin: c.author_name ?? null,
    authoredAt: isoToMs(c.authored_date) ?? 0,
    additions: 0,
    deletions: 0,
  };
}

/** A top-level MR comment, or null for system notes and inline diff notes. */
export function mapNoteToTimeline(note: GlabNote): TimelineEntry | null {
  if (note.system !== false || note.type === 'DiffNote') return null;
  return {
    id: `n_${note.id}`,
    type: 'issue_comment',
    authorLogin: note.author?.username ?? null,
    authorAvatarUrl: note.author?.avatar_url ?? null,
    body: note.body ?? '',
    createdAt: isoToMs(note.created_at) ?? 0,
    url: null,
  };
}

/**
 * A review thread, or null when the discussion is not one. Threads are discussions
 * whose first note is a DiffNote, or resolvable multi-note discussions.
 */
export function mapDiscussionToThread(
  d: GlabDiscussion,
  currentHeadSha: string | null | undefined,
): ReviewThread | null {
  const first = d.notes[0];
  if (!first) return null;
  const isThread = first.type === 'DiffNote' || (d.resolvable === true && d.individual_note === false);
  if (!isThread) return null;
  const position = first.position ?? null;
  const positionHead = position?.head_sha ?? null;
  return {
    id: d.id,
    isResolved: d.resolved === true,
    isOutdated: Boolean(positionHead && currentHeadSha && positionHead !== currentHeadSha),
    path: position ? (position.new_path ?? position.old_path ?? null) : null,
    line: position ? (position.new_line ?? position.old_line ?? null) : null,
    comments: d.notes
      .filter((n) => n.system !== true)
      .map((n) => ({
        id: String(n.id),
        authorLogin: n.author?.username ?? null,
        body: n.body ?? '',
        createdAt: isoToMs(n.created_at) ?? 0,
        url: null,
      })),
  };
}

// ----- Issues ---------------------------------------------------------------

export interface GlabIssue {
  iid: number;
  title: string;
  description?: string | null;
  state: 'opened' | 'closed' | string;
  author?: GlabUser | null;
  assignees?: GlabUser[];
  labels?: string[];
  user_notes_count?: number;
  discussion_locked?: boolean | null;
  web_url?: string;
  milestone?: { iid?: number; title?: string; state?: 'active' | 'closed' | string } | null;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
}

/** `resource_state_events` item (shape from GitLab's API docs, not verified live). */
export interface GlabStateEvent {
  id?: number;
  user?: GlabUser | null;
  created_at?: string | null;
  state?: string;
}

/** `resource_label_events` item (shape from GitLab's API docs, not verified live). */
export interface GlabLabelEvent {
  id?: number;
  user?: GlabUser | null;
  created_at?: string | null;
  label?: { name?: string } | null;
  action?: 'add' | 'remove' | string;
}

export function mapIssueToRow(
  repo: RepoRef,
  workspacePath: string,
  issue: GlabIssue,
  fetchedAt: number,
): HostedIssueRow {
  const milestone =
    issue.milestone && Number.isSafeInteger(issue.milestone.iid) && issue.milestone.title
      ? {
          number: issue.milestone.iid as number,
          title: issue.milestone.title,
          state: issue.milestone.state === 'active' ? ('open' as const) : ('closed' as const),
        }
      : null;
  return {
    id: hostedIssueCacheId(workspacePath, repo, issue.iid),
    workspacePath,
    remote: repo.path,
    number: issue.iid,
    title: issue.title,
    body: issue.description ?? null,
    state: issue.state === 'opened' ? 'open' : 'closed',
    stateReason: null,
    authorLogin: issue.author?.username ?? null,
    authorAvatarUrl: issue.author?.avatar_url ?? null,
    assignees: (issue.assignees ?? [])
      .filter((a): a is GlabUser & { username: string } => Boolean(a.username))
      .map((a) => ({ login: a.username, avatarUrl: a.avatar_url ?? null })),
    labels: (issue.labels ?? []).map((name) => ({ name, color: null, description: null })),
    commentsCount: issue.user_notes_count ?? 0,
    locked: issue.discussion_locked === true,
    htmlUrl: issue.web_url ?? buildWebUrl(repo, 'issue', issue.iid),
    milestone,
    // Like the GitHub mapper, the body is stored in its own field, not in raw.
    raw: (({ description: _description, ...rest }) => rest)(issue),
    createdAt: isoToMs(issue.created_at) ?? 0,
    updatedAt: isoToMs(issue.updated_at) ?? 0,
    closedAt: isoToMs(issue.closed_at),
    fetchedAt,
  };
}

/** A user comment on an issue, or null for a system note. */
export function mapIssueNoteToComment(
  issueId: string,
  note: GlabNote & { updated_at?: string | null },
  fetchedAt: number,
): HostedIssueCommentRow | null {
  if (note.system === true) return null;
  const createdAt = isoToMs(note.created_at) ?? 0;
  const { body: _body, ...raw } = note;
  return {
    issueId,
    id: String(note.id),
    authorLogin: note.author?.username ?? null,
    authorAvatarUrl: note.author?.avatar_url ?? null,
    authorAssociation: null,
    body: note.body ?? '',
    htmlUrl: null,
    raw,
    createdAt,
    updatedAt: isoToMs(note.updated_at) ?? createdAt,
    fetchedAt,
  };
}

/** `closed`/`reopened` timeline events; other resource states (merged, locked, ...) are not issue events. */
export function mapStateEventToRow(
  issueId: string,
  ev: GlabStateEvent,
  fetchedAt: number,
): HostedIssueEventRow | null {
  if (ev.state !== 'closed' && ev.state !== 'reopened') return null;
  return {
    issueId,
    id: `state_${ev.id ?? `${ev.state}:${ev.created_at ?? 'unknown'}`}`,
    event: ev.state,
    actorLogin: ev.user?.username ?? null,
    actorAvatarUrl: ev.user?.avatar_url ?? null,
    raw: ev,
    createdAt: isoToMs(ev.created_at) ?? 0,
    fetchedAt,
  };
}

/** `labeled`/`unlabeled` timeline events. */
export function mapLabelEventToRow(
  issueId: string,
  ev: GlabLabelEvent,
  fetchedAt: number,
): HostedIssueEventRow | null {
  if (ev.action !== 'add' && ev.action !== 'remove') return null;
  return {
    issueId,
    id: `label_${ev.id ?? `${ev.action}:${ev.label?.name ?? ''}:${ev.created_at ?? 'unknown'}`}`,
    event: ev.action === 'add' ? 'labeled' : 'unlabeled',
    actorLogin: ev.user?.username ?? null,
    actorAvatarUrl: ev.user?.avatar_url ?? null,
    raw: ev,
    createdAt: isoToMs(ev.created_at) ?? 0,
    fetchedAt,
  };
}

const MERGE_BLOCK_REASONS: Record<string, string> = {
  not_approved: 'approvals required',
  ci_must_pass: 'pipeline must succeed',
  ci_still_running: 'pipeline must succeed',
  discussions_not_resolved: 'unresolved discussions',
  conflict: 'merge conflicts',
  need_rebase: 'rebase required',
  draft_status: 'merge request is a draft',
  blocked_status: 'blocked by another merge request',
};

/** Plain-words explanation of a merge request's `detailed_merge_status` after GitLab refused a merge. */
export function describeMergeBlock(detailedMergeStatus: string): string {
  const reason = MERGE_BLOCK_REASONS[detailedMergeStatus];
  return reason
    ? `Merge blocked by GitLab: ${reason} (${detailedMergeStatus})`
    : `Merge blocked by GitLab: ${detailedMergeStatus}`;
}
