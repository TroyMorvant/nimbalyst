import type { RepoRef } from '../../../shared/sourceHost';

// TEMPORARY: removed in the IPC task. IPC payloads, the poll scheduler, and
// the adoption service still carry a github.com `owner/repo` string; this
// adapts it at the boundary until those callers receive a resolved RepoRef.
export function githubRepoRefFromRemote(remote: string): RepoRef {
  return { provider: 'github', host: 'github.com', path: remote };
}
