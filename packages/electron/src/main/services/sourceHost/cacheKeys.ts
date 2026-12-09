import { createHash } from 'crypto';
import type { RepoRef } from '../../../shared/sourceHost';

/**
 * Storage key for the `remote` column of the PR and issue caches. github.com keeps the
 * bare `owner/repo` so rows cached before provider routing stay addressable; every
 * other provider or host is qualified so two sources with the same project path never
 * share a row. The key is storage-only: rows handed to callers keep `remote: repo.path`.
 */
export function cacheRemoteKey(repo: RepoRef): string {
  return repo.provider === 'github' && repo.host === 'github.com'
    ? repo.path
    : `${repo.provider}:${repo.host}:${repo.path}`;
}

/** Cached change-request id. github.com keeps the original `pr_<owner>_<repo>_<n>` shape. */
export function makeChangeRequestId(repo: RepoRef, number: number): string {
  const path = repo.path.replace(/\//g, '_');
  return repo.provider === 'github' && repo.host === 'github.com'
    ? `pr_${path}_${number}`
    : `pr_${repo.provider}_${repo.host}_${path}_${number}`;
}

/** Cached issue id, scoped by workspace and by the provider-qualified remote key. */
export function hostedIssueCacheId(workspacePath: string, repo: RepoRef, number: number): string {
  const workspaceKey = createHash('sha256').update(workspacePath).digest('hex').slice(0, 16);
  return `issue_${workspaceKey}_${cacheRemoteKey(repo).replace(/[^A-Za-z0-9_-]/g, '_')}_${number}`;
}
