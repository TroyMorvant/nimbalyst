// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { RepoRef } from '../../../../shared/sourceHost';
import { githubIssueCacheId } from '../../GhApiService.issues';
import type { ChangeRequestRow } from '../../PullRequestsStore';
import { cacheRemoteKey, hostedIssueCacheId, makeChangeRequestId, toStoredChangeRequestRow } from '../cacheKeys';

const gh: RepoRef = { provider: 'github', host: 'github.com', path: 'o/r' };
const ghe: RepoRef = { provider: 'github', host: 'ghe.corp', path: 'o/r' };
const gl: RepoRef = { provider: 'gitlab', host: 'gitlab.com', path: 'a/b/c' };

describe('cacheRemoteKey', () => {
  it('keeps the bare path for github.com so existing rows stay addressable', () => {
    expect(cacheRemoteKey(gh)).toBe('o/r');
  });

  it('qualifies every other provider and host', () => {
    expect(cacheRemoteKey(ghe)).toBe('github:ghe.corp:o/r');
    expect(cacheRemoteKey(gl)).toBe('gitlab:gitlab.com:a/b/c');
  });
});

describe('makeChangeRequestId', () => {
  it('keeps the github.com shape', () => {
    expect(makeChangeRequestId(gh, 7)).toBe('pr_o_r_7');
  });

  it('prefixes provider and host otherwise and replaces every slash', () => {
    expect(makeChangeRequestId(gl, 7)).toBe('pr_gitlab_gitlab.com_a_b_c_7');
    expect(makeChangeRequestId(ghe, 7)).toBe('pr_github_ghe.corp_o_r_7');
  });
});

describe('hostedIssueCacheId', () => {
  it('matches the existing github issue id for github.com', () => {
    expect(hostedIssueCacheId('/work/space', gh, 3)).toBe(githubIssueCacheId('/work/space', 'o/r', 3));
  });

  it('differs between providers sharing a path', () => {
    const other: RepoRef = { provider: 'gitlab', host: 'gitlab.com', path: 'o/r' };
    expect(hostedIssueCacheId('/w', other, 3)).not.toBe(hostedIssueCacheId('/w', gh, 3));
    expect(hostedIssueCacheId('/w', other, 3)).toBe('issue_' + hostedIssueCacheId('/w', gh, 3).split('_')[1] + '_gitlab_gitlab_com_o_r_3');
  });
});

describe('toStoredChangeRequestRow', () => {
  it('replaces remote with the storage key and leaves the input row untouched', () => {
    const row = { id: 'x', remote: 'a/b/c', number: 1 } as ChangeRequestRow;
    const stored = toStoredChangeRequestRow(row, gl);
    expect(stored).toEqual({ id: 'x', remote: 'gitlab:gitlab.com:a/b/c', number: 1 });
    expect(row.remote).toBe('a/b/c');
    expect(toStoredChangeRequestRow({ ...row, remote: 'o/r' }, gh).remote).toBe('o/r');
  });
});
