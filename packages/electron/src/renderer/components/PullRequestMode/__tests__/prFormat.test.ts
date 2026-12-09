// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { RepoRef } from '../../../../shared/sourceHost';
import type { ChangeRequestRow } from '../../../services/RendererPullRequestService';
import { buildPrContextItem, buildReviewContributionDraft } from '../prFormat';
import { buildInvestigateDraft, buildIssueContextItem, issueHtmlUrl } from '../issues/issueFormat';

const ghe: RepoRef = { provider: 'github', host: 'ghe.corp', path: 'o/r' };
const dotCom: RepoRef = { provider: 'github', host: 'github.com', path: 'o/r' };

describe('review prompt URLs follow the repo host', () => {
  it('uses the GitHub Enterprise host in the PR url and the gh command hints', () => {
    const draft = buildReviewContributionDraft(ghe, 7);

    expect(draft).toContain('https://ghe.corp/o/r/pull/7');
    expect(draft).toContain('gh pr view 7 --repo ghe.corp/o/r');
    expect(draft).toContain('gh pr diff 7 --repo ghe.corp/o/r');
    expect(draft).not.toContain('github.com');
  });

  it('keeps the bare owner/repo form of --repo for github.com', () => {
    const draft = buildReviewContributionDraft(dotCom, 7);

    expect(draft).toContain('https://github.com/o/r/pull/7');
    expect(draft).toContain('gh pr view 7 --repo o/r');
  });

  it('keeps the GitHub prompt byte-for-byte', () => {
    expect(buildReviewContributionDraft(dotCom, 7)).toBe([
      'Review pull request https://github.com/o/r/pull/7 (repo o/r, PR #7) and report your findings here.',
      '',
      'This is a read-only review. Do not edit, commit, push, merge, or post anything to GitHub.',
      '',
      '1. Read the PR: `gh pr view 7 --repo o/r` and `gh pr diff 7 --repo o/r`, plus the surrounding code for context.',
      '2. Look for correctness bugs, regressions, missing tests, and mismatches with the conventions already used in the files it touches.',
      '3. Reply with a one-line recommendation, then the findings most important first, each citing file and line.',
    ].join('\n'));
  });

  it('builds a GitLab merge request prompt with glab -R and the ! prefix', () => {
    const draft = buildReviewContributionDraft({ provider: 'gitlab', host: 'gitlab.com', path: 'a/b/c' }, 7);

    expect(draft).toContain('https://gitlab.com/a/b/c/-/merge_requests/7');
    expect(draft).toContain('MR !7');
    expect(draft).toContain('`glab mr view 7 -R https://gitlab.com/a/b/c --comments`');
    expect(draft).toContain('`glab mr diff 7 -R https://gitlab.com/a/b/c`');
    expect(draft).toContain('post anything to GitLab.');
    expect(draft).not.toContain('gh pr');
    expect(draft).not.toContain('#7');
  });

  it('addresses a self-managed GitLab host by full URL', () => {
    const draft = buildReviewContributionDraft({ provider: 'gitlab', host: 'gitlab.corp', path: 'g/sub/p' }, 3);

    expect(draft).toContain('https://gitlab.corp/g/sub/p/-/merge_requests/3');
    expect(draft).toContain('glab mr view 3 -R https://gitlab.corp/g/sub/p --comments');
  });
});

describe('issue URLs follow the repo host', () => {
  it('builds the investigate draft and the fallback issue url from buildWebUrl', () => {
    expect(buildInvestigateDraft(ghe, 12)).toBe('/investigate https://ghe.corp/o/r/issues/12');
    expect(issueHtmlUrl({ number: 12, htmlUrl: '' } as never, ghe)).toBe('https://ghe.corp/o/r/issues/12');
  });

  it('names linked merge requests with ! and points a long GitLab body at GitLab', () => {
    const issue = {
      number: 12, title: 'T', body: 'x'.repeat(1300), state: 'open', stateReason: null, authorLogin: 'dev',
      assignees: [], labels: [], milestone: null, htmlUrl: '', commentsCount: 0, createdAt: 0, updatedAt: 0,
    } as never;
    const gitlab = buildIssueContextItem({ provider: 'gitlab', host: 'gitlab.com', path: 'a/b' }, issue, [4]).description;
    const github = buildIssueContextItem(dotCom, issue, [4]).description;

    expect(gitlab).toContain('Linked merge requests: !4');
    expect(gitlab).toContain('read the full issue on GitLab');
    expect(github).toContain('Linked pull requests: #4');
    expect(github).toContain('read the full issue on GitHub');
  });
});

describe('PR context item', () => {
  const row = (raw: unknown): ChangeRequestRow => ({
    id: 'mr-7', workspaceId: '/ws', remote: 'a/b/c', number: 7, title: 'T', body: null, state: 'open',
    isDraft: false, authorLogin: 'dev', authorAvatarUrl: null, headRef: 'f', headSha: 's', baseRef: 'main',
    mergeable: null, commentsCount: 0, reviewCommentsCount: 0, additions: 0, deletions: 0, changedFiles: 0,
    ciStatus: null, reviewers: [], labels: [], raw, etag: null, createdAt: 0, updatedAt: 0, fetchedAt: 0,
  } as ChangeRequestRow);
  const gitlab: RepoRef = { provider: 'gitlab', host: 'gitlab.com', path: 'a/b/c' };

  it('names a GitLab merge request with ! and its web_url', () => {
    const item = buildPrContextItem(gitlab, row({ web_url: 'https://gitlab.com/a/b/c/-/merge_requests/7' }));

    expect(item.label).toBe('MR !7');
    expect(item.description).toContain('Merge request: !7 T');
    expect(item.description).toContain('URL: https://gitlab.com/a/b/c/-/merge_requests/7');
  });

  it('builds the GitLab link when the cached row has neither html_url nor web_url', () => {
    const item = buildPrContextItem({ ...gitlab, host: 'gl.corp' }, row({}));

    expect(item.description).toContain('URL: https://gl.corp/a/b/c/-/merge_requests/7');
  });
});
