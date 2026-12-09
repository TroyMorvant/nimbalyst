// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { hostedIssueCacheId } from '../sourceHost/cacheKeys';
import type { RepoRef } from '../../../shared/sourceHost';
import {
  countDiffLines,
  mapCommitToRow,
  mapDiffToFileRow,
  mapDiscussionToThread,
  mapIssueNoteToComment,
  mapIssueToRow,
  mapJobToCheckRow,
  mapLabelEventToRow,
  mapStateEventToRow,
  mapMergeRequestToRow,
  mapNoteToTimeline,
  type GlabDiscussion,
  type GlabIssue,
  type GlabMergeRequest,
  describeMergeBlock,
} from '../glabMappers';

const REPO: RepoRef = { provider: 'gitlab', host: 'gitlab.example', path: 'grp/sub/proj' };
const FETCHED = 1_700_000_000_000;

function mr(overrides: Partial<GlabMergeRequest> = {}): GlabMergeRequest {
  return {
    iid: 12,
    title: 'Add widget',
    description: 'Body',
    state: 'opened',
    draft: false,
    work_in_progress: false,
    author: { username: 'alice', avatar_url: 'https://a/av.png' },
    source_branch: 'feat',
    target_branch: 'main',
    sha: 'abc123',
    has_conflicts: false,
    detailed_merge_status: 'mergeable',
    user_notes_count: 4,
    reviewers: [{ username: 'bob' }],
    labels: ['bug', 'ui'],
    web_url: 'https://gitlab.example/grp/sub/proj/-/merge_requests/12',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

describe('mapMergeRequestToRow', () => {
  it('maps a list item with a nested project path', () => {
    const input = mr();
    const row = mapMergeRequestToRow(REPO, 'ws', input, FETCHED);
    expect(row).toMatchObject({
      id: 'pr_gitlab_gitlab.example_grp_sub_proj_12',
      workspaceId: 'ws',
      remote: 'grp/sub/proj',
      number: 12,
      title: 'Add widget',
      body: 'Body',
      state: 'open',
      isDraft: false,
      authorLogin: 'alice',
      authorAvatarUrl: 'https://a/av.png',
      headRef: 'feat',
      headSha: 'abc123',
      baseRef: 'main',
      mergeable: 'mergeable',
      commentsCount: 4,
      reviewCommentsCount: 0,
      additions: 0,
      deletions: 0,
      changedFiles: 0,
      ciStatus: null,
      reviewers: [{ login: 'bob', state: 'requested' }],
      labels: ['bug', 'ui'],
      etag: null,
      createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
      updatedAt: Date.parse('2026-01-02T00:00:00.000Z'),
      fetchedAt: FETCHED,
    });
    expect((row.raw as { html_url: string }).html_url).toBe(input.web_url);
    expect((input as { html_url?: string }).html_url).toBeUndefined();
  });

  it.each([
    ['opened', 'open'],
    ['merged', 'merged'],
    ['closed', 'closed'],
    ['locked', 'closed'],
  ] as const)('maps state %s to %s', (state, expected) => {
    expect(mapMergeRequestToRow(REPO, 'ws', mr({ state }), FETCHED).state).toBe(expected);
  });

  it('prefers conflicts over the merge status and falls back to unknown', () => {
    expect(mapMergeRequestToRow(REPO, 'ws', mr({ has_conflicts: true }), FETCHED).mergeable).toBe('conflicting');
    expect(
      mapMergeRequestToRow(REPO, 'ws', mr({ detailed_merge_status: 'ci_still_running' }), FETCHED).mergeable,
    ).toBe('unknown');
  });

  it('treats work_in_progress as a draft', () => {
    expect(mapMergeRequestToRow(REPO, 'ws', mr({ draft: undefined, work_in_progress: true }), FETCHED).isDraft).toBe(true);
  });

  it('reads changes_count as a number, including the capped form', () => {
    expect(mapMergeRequestToRow(REPO, 'ws', mr({ changes_count: '3' }), FETCHED).changedFiles).toBe(3);
    expect(mapMergeRequestToRow(REPO, 'ws', mr({ changes_count: '1000+' }), FETCHED).changedFiles).toBe(1000);
  });

  it.each([
    ['success', 'success'],
    ['failed', 'failure'],
    ['created', 'pending'],
    ['waiting_for_resource', 'pending'],
    ['preparing', 'pending'],
    ['pending', 'pending'],
    ['running', 'pending'],
    ['scheduled', 'pending'],
    ['manual', 'pending'],
    ['canceled', null],
    ['skipped', null],
  ] as const)('maps pipeline status %s to ciStatus %s', (status, expected) => {
    expect(
      mapMergeRequestToRow(REPO, 'ws', mr({ head_pipeline: { id: 1, status } }), FETCHED).ciStatus,
    ).toBe(expected);
  });

  it('has no ciStatus without a head pipeline', () => {
    expect(mapMergeRequestToRow(REPO, 'ws', mr({ head_pipeline: null }), FETCHED).ciStatus).toBeNull();
  });
});

describe('mapDiffToFileRow', () => {
  const base = {
    old_path: 'a.ts',
    new_path: 'a.ts',
    new_file: false,
    deleted_file: false,
    renamed_file: false,
    too_large: false,
    diff: '@@ -1,3 +1,3 @@\n context\n-old\n--- sql comment removed\n+new\n+++ added counter\n+added\n',
  };

  it('counts hunk lines and keeps the patch for a modified file', () => {
    expect(mapDiffToFileRow('p', base, FETCHED)).toEqual({
      prId: 'p',
      path: 'a.ts',
      status: 'modified',
      additions: 3,
      deletions: 2,
      patch: base.diff,
      previousPath: null,
      fetchedAt: FETCHED,
    });
  });

  it('maps a rename with its previous path', () => {
    const row = mapDiffToFileRow('p', { ...base, old_path: 'old.ts', new_path: 'new.ts', renamed_file: true }, FETCHED);
    expect(row).toMatchObject({ path: 'new.ts', status: 'renamed', previousPath: 'old.ts' });
  });

  it('drops the patch for a too_large diff', () => {
    const row = mapDiffToFileRow('p', { ...base, too_large: true, diff: '' }, FETCHED);
    expect(row).toMatchObject({ patch: null, additions: 0, deletions: 0 });
  });

  it('maps added and deleted files', () => {
    expect(mapDiffToFileRow('p', { ...base, new_file: true }, FETCHED).status).toBe('added');
    expect(mapDiffToFileRow('p', { ...base, deleted_file: true }, FETCHED).status).toBe('removed');
  });

  it('ignores file header lines before the first hunk', () => {
    expect(countDiffLines('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n')).toEqual({ additions: 1, deletions: 1 });
  });
});

describe('mapJobToCheckRow', () => {
  const job = {
    id: 9,
    name: 'unit',
    stage: 'test',
    status: 'success',
    allow_failure: false,
    web_url: 'https://gitlab.example/j/9',
    started_at: '2026-01-01T00:00:00.000Z',
    finished_at: '2026-01-01T00:05:00.000Z',
  };

  it('maps names, url and times', () => {
    expect(mapJobToCheckRow('p', job, FETCHED)).toEqual({
      prId: 'p',
      checkName: 'test: unit',
      status: 'completed',
      conclusion: 'success',
      detailsUrl: 'https://gitlab.example/j/9',
      startedAt: Date.parse(job.started_at),
      completedAt: Date.parse(job.finished_at),
      fetchedAt: FETCHED,
    });
  });

  it.each([
    ['created', false, 'queued', null],
    ['pending', false, 'queued', null],
    ['waiting_for_resource', false, 'queued', null],
    ['preparing', false, 'queued', null],
    ['scheduled', false, 'queued', null],
    ['running', false, 'in_progress', null],
    ['success', false, 'completed', 'success'],
    ['failed', false, 'completed', 'failure'],
    ['failed', true, 'completed', 'neutral'],
    ['canceled', false, 'completed', 'cancelled'],
    ['skipped', false, 'completed', 'skipped'],
    ['manual', false, 'completed', 'action_required'],
  ] as const)('maps %s (allow_failure %s) to %s/%s', (status, allowFailure, expStatus, expConclusion) => {
    const row = mapJobToCheckRow(
      'p',
      { ...job, status, allow_failure: allowFailure, started_at: null, finished_at: null },
      FETCHED,
    );
    expect(row).toMatchObject({ status: expStatus, conclusion: expConclusion, startedAt: null, completedAt: null });
  });
});

describe('mapCommitToRow', () => {
  it('maps id, message, author name and date with zero stats', () => {
    expect(
      mapCommitToRow('p', {
        id: 'sha1',
        message: 'Fix it\n\nBody',
        author_name: 'Alice',
        authored_date: '2026-01-01T00:00:00.000Z',
      }),
    ).toEqual({
      prId: 'p',
      sha: 'sha1',
      message: 'Fix it\n\nBody',
      authorLogin: 'Alice',
      authoredAt: Date.parse('2026-01-01T00:00:00.000Z'),
      additions: 0,
      deletions: 0,
    });
  });
});

describe('mapNoteToTimeline', () => {
  const note = {
    id: 5,
    body: 'Looks good',
    author: { username: 'bob', avatar_url: 'https://a/b.png' },
    created_at: '2026-01-03T00:00:00.000Z',
    system: false,
    type: null,
  };

  it('maps a user comment', () => {
    expect(mapNoteToTimeline(note)).toEqual({
      id: 'n_5',
      type: 'issue_comment',
      authorLogin: 'bob',
      authorAvatarUrl: 'https://a/b.png',
      body: 'Looks good',
      createdAt: Date.parse(note.created_at),
      url: null,
    });
  });

  it('skips system notes and diff notes', () => {
    expect(mapNoteToTimeline({ ...note, system: true })).toBeNull();
    expect(mapNoteToTimeline({ ...note, type: 'DiffNote' })).toBeNull();
  });
});

describe('mapDiscussionToThread', () => {
  const diffNote = {
    id: 1,
    type: 'DiffNote' as const,
    body: 'nit',
    author: { username: 'bob' },
    created_at: '2026-01-04T00:00:00.000Z',
    system: false,
    position: { new_path: 'src/a.ts', old_path: 'src/a.ts', new_line: 10, old_line: null, head_sha: 'head1' },
  };
  const discussion: GlabDiscussion = {
    id: 'd1',
    individual_note: false,
    resolvable: true,
    resolved: true,
    notes: [diffNote, { ...diffNote, id: 2, type: 'DiffNote', body: 'fixed', author: { username: 'alice' } }],
  };

  it('maps a diff discussion on the current head', () => {
    expect(mapDiscussionToThread(discussion, 'head1')).toEqual({
      id: 'd1',
      isResolved: true,
      isOutdated: false,
      path: 'src/a.ts',
      line: 10,
      comments: [
        { id: '1', authorLogin: 'bob', body: 'nit', createdAt: Date.parse(diffNote.created_at), url: null },
        { id: '2', authorLogin: 'alice', body: 'fixed', createdAt: Date.parse(diffNote.created_at), url: null },
      ],
    });
  });

  it('marks a thread outdated when its position head differs from the MR head', () => {
    expect(mapDiscussionToThread(discussion, 'head2')?.isOutdated).toBe(true);
  });

  it('falls back to the old path and line for a removed line', () => {
    const removed = {
      ...discussion,
      notes: [{ ...diffNote, position: { new_path: null, old_path: 'gone.ts', new_line: null, old_line: 4, head_sha: 'head1' } }],
    };
    expect(mapDiscussionToThread(removed, 'head1')).toMatchObject({ path: 'gone.ts', line: 4 });
  });

  it('keeps a resolvable general discussion without a position', () => {
    const general = {
      id: 'd2',
      individual_note: false,
      resolvable: true,
      resolved: false,
      notes: [{ ...diffNote, type: 'DiscussionNote' as const, position: undefined }],
    };
    expect(mapDiscussionToThread(general, 'head1')).toMatchObject({
      id: 'd2',
      isResolved: false,
      isOutdated: false,
      path: null,
      line: null,
    });
  });

  it('skips individual notes', () => {
    const single = {
      id: 'd3',
      individual_note: true,
      resolvable: false,
      resolved: false,
      notes: [{ ...diffNote, type: null, position: undefined }],
    };
    expect(mapDiscussionToThread(single, 'head1')).toBeNull();
  });
});

describe('issue mappers', () => {
  const WS = '/ws';
  function issue(overrides: Partial<GlabIssue> = {}): GlabIssue {
    return {
      iid: 7,
      title: 'Broken thing',
      description: 'Details',
      state: 'opened',
      author: { username: 'alice', avatar_url: 'https://a/av.png' },
      assignees: [{ username: 'bob', avatar_url: null }, { avatar_url: 'x' }],
      labels: ['bug', 'p1'],
      user_notes_count: 3,
      discussion_locked: null,
      web_url: 'https://gitlab.example/grp/sub/proj/-/issues/7',
      milestone: { iid: 2, title: 'v1', state: 'active' },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-02T00:00:00.000Z',
      closed_at: null,
      ...overrides,
    };
  }

  it('maps an opened issue to a row keyed by the issue cache id, keeping remote as the path', () => {
    const row = mapIssueToRow(REPO, WS, issue(), FETCHED);
    expect(row).toMatchObject({
      id: hostedIssueCacheId(WS, REPO, 7),
      workspacePath: WS,
      remote: 'grp/sub/proj',
      number: 7,
      title: 'Broken thing',
      body: 'Details',
      state: 'open',
      stateReason: null,
      authorLogin: 'alice',
      authorAvatarUrl: 'https://a/av.png',
      assignees: [{ login: 'bob', avatarUrl: null }],
      labels: [
        { name: 'bug', color: null, description: null },
        { name: 'p1', color: null, description: null },
      ],
      commentsCount: 3,
      locked: false,
      htmlUrl: 'https://gitlab.example/grp/sub/proj/-/issues/7',
      milestone: { number: 2, title: 'v1', state: 'open' },
      createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
      updatedAt: Date.parse('2026-01-02T00:00:00.000Z'),
      closedAt: null,
      fetchedAt: FETCHED,
    });
  });

  it('maps closed state, closed_at, a closed milestone and a locked discussion', () => {
    const row = mapIssueToRow(
      REPO,
      WS,
      issue({
        state: 'closed',
        closed_at: '2026-01-03T00:00:00.000Z',
        discussion_locked: true,
        milestone: { iid: 3, title: 'v0', state: 'closed' },
      }),
      FETCHED,
    );
    expect(row.state).toBe('closed');
    expect(row.closedAt).toBe(Date.parse('2026-01-03T00:00:00.000Z'));
    expect(row.locked).toBe(true);
    expect(row.milestone).toEqual({ number: 3, title: 'v0', state: 'closed' });
  });

  it('tolerates missing optional fields', () => {
    const row = mapIssueToRow(
      REPO,
      WS,
      { iid: 1, title: 't', state: 'opened', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' },
      FETCHED,
    );
    expect(row).toMatchObject({
      body: null,
      authorLogin: null,
      assignees: [],
      labels: [],
      commentsCount: 0,
      locked: false,
      milestone: null,
      closedAt: null,
    });
    expect(row.htmlUrl).toBe('https://gitlab.example/grp/sub/proj/-/issues/1');
  });

  it('maps a user note to a comment row and drops system notes', () => {
    const id = hostedIssueCacheId(WS, REPO, 7);
    const note = {
      id: 99,
      body: 'hello',
      author: { username: 'carol', avatar_url: null },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T01:00:00.000Z',
      system: false,
    };
    expect(mapIssueNoteToComment(id, note, FETCHED)).toMatchObject({
      issueId: id,
      id: '99',
      authorLogin: 'carol',
      body: 'hello',
      authorAssociation: null,
      createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
      updatedAt: Date.parse('2026-01-01T01:00:00.000Z'),
      fetchedAt: FETCHED,
    });
    expect(mapIssueNoteToComment(id, { ...note, system: true }, FETCHED)).toBeNull();
  });

  it('maps state events and ignores states with no issue timeline meaning', () => {
    const id = hostedIssueCacheId(WS, REPO, 7);
    const ev = { id: 5, user: { username: 'dan', avatar_url: 'u' }, created_at: '2026-01-02T00:00:00.000Z', state: 'closed' };
    expect(mapStateEventToRow(id, ev, FETCHED)).toMatchObject({
      issueId: id,
      id: 'state_5',
      event: 'closed',
      actorLogin: 'dan',
      actorAvatarUrl: 'u',
      createdAt: Date.parse('2026-01-02T00:00:00.000Z'),
    });
    expect(mapStateEventToRow(id, { ...ev, state: 'reopened' }, FETCHED)?.event).toBe('reopened');
    expect(mapStateEventToRow(id, { ...ev, state: 'locked' }, FETCHED)).toBeNull();
  });

  it('maps label events to labeled and unlabeled', () => {
    const id = hostedIssueCacheId(WS, REPO, 7);
    const ev = { id: 6, user: null, created_at: '2026-01-02T00:00:00.000Z', label: { name: 'bug' }, action: 'add' as const };
    expect(mapLabelEventToRow(id, ev, FETCHED)).toMatchObject({ id: 'label_6', event: 'labeled', actorLogin: null });
    expect(mapLabelEventToRow(id, { ...ev, action: 'remove' }, FETCHED)?.event).toBe('unlabeled');
    expect(mapLabelEventToRow(id, { ...ev, action: undefined }, FETCHED)).toBeNull();
  });
});

describe('describeMergeBlock', () => {
  it.each([
    ['not_approved', 'Merge blocked by GitLab: approvals required (not_approved)'],
    ['ci_must_pass', 'Merge blocked by GitLab: pipeline must succeed (ci_must_pass)'],
    ['ci_still_running', 'Merge blocked by GitLab: pipeline must succeed (ci_still_running)'],
    ['discussions_not_resolved', 'Merge blocked by GitLab: unresolved discussions (discussions_not_resolved)'],
    ['conflict', 'Merge blocked by GitLab: merge conflicts (conflict)'],
    ['need_rebase', 'Merge blocked by GitLab: rebase required (need_rebase)'],
    ['draft_status', 'Merge blocked by GitLab: merge request is a draft (draft_status)'],
    ['blocked_status', 'Merge blocked by GitLab: blocked by another merge request (blocked_status)'],
    ['jira_association_missing', 'Merge blocked by GitLab: jira_association_missing'],
  ])('%s', (status, expected) => {
    expect(describeMergeBlock(status)).toBe(expected);
  });
});
