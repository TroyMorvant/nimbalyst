import { describe, it, expect } from 'vitest';
import {
  computePrPermissions,
  mergeableStateOf,
  viewerCanMergeOf,
  type PrPermissionInputs,
} from '../prPermissions';
import type { RepoCapabilities } from '../GhApiService';

function caps(overrides: Partial<RepoCapabilities> = {}): RepoCapabilities {
  return {
    viewerLogin: 'octocat',
    permissions: { admin: false, maintain: false, push: false, triage: false, pull: true },
    allowSquashMerge: true,
    allowMergeCommit: true,
    allowRebaseMerge: true,
    deleteBranchOnMerge: false,
    ...overrides,
  };
}

function pr(overrides: Partial<PrPermissionInputs> = {}): PrPermissionInputs {
  return {
    state: 'open',
    isDraft: false,
    authorLogin: 'someone-else',
    mergeable: true,
    mergeableState: 'clean',
    ...overrides,
  };
}

describe('computePrPermissions', () => {
  it('hides merge for read-only access', () => {
    const result = computePrPermissions(caps({ permissions: { admin: false, maintain: false, push: false, triage: false, pull: true } }), pr());
    expect(result.canMerge).toBe(false);
  });

  it('allows merge with push access on an open, non-draft PR', () => {
    const result = computePrPermissions(
      caps({ permissions: { admin: false, maintain: false, push: true, triage: false, pull: true } }),
      pr(),
    );
    expect(result.canMerge).toBe(true);
  });

  it('allows merge with maintain or admin access', () => {
    const maintain = computePrPermissions(
      caps({ permissions: { admin: false, maintain: true, push: false, triage: false, pull: true } }),
      pr(),
    );
    const admin = computePrPermissions(
      caps({ permissions: { admin: true, maintain: false, push: false, triage: false, pull: true } }),
      pr(),
    );
    expect(maintain.canMerge).toBe(true);
    expect(admin.canMerge).toBe(true);
  });

  it('forbids merge on a draft PR even with write access', () => {
    const result = computePrPermissions(
      caps({ permissions: { admin: false, maintain: false, push: true, triage: false, pull: true } }),
      pr({ isDraft: true }),
    );
    expect(result.canMerge).toBe(false);
  });

  it('forbids merge on a closed/merged PR', () => {
    const write = { admin: false, maintain: false, push: true, triage: false, pull: true };
    expect(computePrPermissions(caps({ permissions: write }), pr({ state: 'closed' })).canMerge).toBe(false);
    expect(computePrPermissions(caps({ permissions: write }), pr({ state: 'merged' })).canMerge).toBe(false);
  });

  it('hides Approve on your own PR (GitHub forbids self-approval)', () => {
    const result = computePrPermissions(caps({ viewerLogin: 'octocat' }), pr({ authorLogin: 'octocat' }));
    expect(result.canApprove).toBe(false);
  });

  it('allows Approve on someone else’s open PR with read access', () => {
    const result = computePrPermissions(caps({ viewerLogin: 'octocat' }), pr({ authorLogin: 'other' }));
    expect(result.canApprove).toBe(true);
  });

  it('hides Approve on a closed PR', () => {
    const result = computePrPermissions(caps(), pr({ state: 'closed' }));
    expect(result.canApprove).toBe(false);
  });

  it('exposes only the merge methods the repo allows', () => {
    const result = computePrPermissions(
      caps({
        permissions: { admin: false, maintain: false, push: true, triage: false, pull: true },
        allowSquashMerge: true,
        allowMergeCommit: false,
        allowRebaseMerge: false,
      }),
      pr(),
    );
    expect(result.mergeMethods).toEqual({ squash: true, merge: false, rebase: false });
  });

  it('falls back to offering all methods when a writer has no flags resolved', () => {
    const result = computePrPermissions(
      caps({
        permissions: { admin: false, maintain: false, push: true, triage: false, pull: true },
        allowSquashMerge: false,
        allowMergeCommit: false,
        allowRebaseMerge: false,
      }),
      pr(),
    );
    expect(result.mergeMethods).toEqual({ squash: true, merge: true, rebase: true });
  });

  it('passes through normalized mergeable / mergeableState', () => {
    const conflicting = computePrPermissions(caps(), pr({ mergeable: false, mergeableState: 'dirty' }));
    expect(conflicting.mergeable).toBe(false);
    expect(conflicting.mergeableState).toBe('dirty');
  });
});

describe('mergeableStateOf', () => {
  it.each([
    [{ mergeable_state: 'clean' }, 'clean'],
    [{ mergeable_state: 'behind' }, 'behind'],
    [{}, null],
    [undefined, null],
    [{ detailed_merge_status: 'not_approved' }, 'blocked'],
    [{ detailed_merge_status: 'ci_must_pass' }, 'blocked'],
    [{ detailed_merge_status: 'discussions_not_resolved' }, 'blocked'],
    [{ detailed_merge_status: 'need_rebase' }, 'blocked'],
    [{ detailed_merge_status: 'conflict' }, 'dirty'],
    [{ detailed_merge_status: 'mergeable' }, 'clean'],
    [{ detailed_merge_status: 'checking' }, 'checking'],
  ])('maps %j to %s', (raw, expected) => {
    expect(mergeableStateOf(raw)).toBe(expected);
  });
});

describe('viewerCanMergeOf', () => {
  it.each([
    ['gitlab', { user: { can_merge: true } }, true],
    ['gitlab', { user: { can_merge: false } }, false],
    ['gitlab', { user: {} }, null],
    ['gitlab', {}, null],
    ['gitlab', undefined, null],
    ['gitlab', { user: { can_merge: 'yes' } }, null],
    // GitHub's raw `user` is the PR author; it never decides merge access.
    ['github', { user: { can_merge: false } }, null],
  ] as const)('%s raw %j -> %s', (provider, raw, expected) => {
    expect(viewerCanMergeOf(provider, raw)).toBe(expected);
  });
});

describe('computePrPermissions with viewerCanMerge', () => {
  const developer = { admin: false, maintain: false, push: true, triage: true, pull: true };
  const reporter = { admin: false, maintain: false, push: false, triage: true, pull: true };

  it.each([
    ['push access, GitLab says no', developer, false, {}, false],
    ['no push access, GitLab says yes', reporter, true, {}, true],
    ['GitLab says yes but the MR is a draft', developer, true, { isDraft: true }, false],
    ['GitLab says yes but the MR is merged', developer, true, { state: 'merged' as const }, false],
    ['field absent: falls back to push access', developer, null, {}, true],
    ['field absent, no push access', reporter, null, {}, false],
  ])('%s', (_label, permissions, viewerCanMerge, prOverrides, expected) => {
    const result = computePrPermissions(caps({ permissions }), pr({ ...prOverrides, viewerCanMerge }));
    expect(result.canMerge).toBe(expected);
  });
});
