// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { RepoRef } from '../../../../shared/sourceHost';
import { buildReviewContributionDraft } from '../prFormat';
import { buildInvestigateDraft, issueHtmlUrl } from '../issues/issueFormat';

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

  it('builds a GitLab merge request url and uses glab for a GitLab repo', () => {
    const draft = buildReviewContributionDraft({ provider: 'gitlab', host: 'gitlab.corp', path: 'g/sub/p' }, 3);

    expect(draft).toContain('https://gitlab.corp/g/sub/p/-/merge_requests/3');
    expect(draft).toContain('glab mr view 3 --repo gitlab.corp/g/sub/p');
    expect(draft).not.toContain('gh pr');
  });
});

describe('issue URLs follow the repo host', () => {
  it('builds the investigate draft and the fallback issue url from buildWebUrl', () => {
    expect(buildInvestigateDraft(ghe, 12)).toBe('/investigate https://ghe.corp/o/r/issues/12');
    expect(issueHtmlUrl({ number: 12, htmlUrl: '' } as never, ghe)).toBe('https://ghe.corp/o/r/issues/12');
  });
});
