/**
 * Backend-module source host API: `ctx.services.getSourceHost()`.
 *
 * Tells a backend module which code host (GitHub, GitLab) the app uses for
 * the module's own workspace, so the module and the app never disagree about
 * the provider. The answer is the app's own resolution: the per-project
 * provider setting when one is set, otherwise the host of the workspace's git
 * remote (`github.com`, `gitlab.com`, or a self-hosted host the app has
 * already identified). The call never runs `gh` or `glab`.
 *
 * No permission is required: the call is read-only and reveals only what
 * `git remote -v` in the workspace already reveals.
 */

/** Code host providers the app knows how to talk to. */
export type ExtensionSourceHostProvider = 'github' | 'gitlab';

/**
 * - `resolved`: the app knows the provider. `host` is the lowercased web/API
 *   host (for example `github.com` or `gitlab.example.com`); `path` is the full
 *   project path without `.git` (for example `group/subgroup/repo`).
 * - `unresolved`: the workspace has a parseable remote on a host the app has
 *   not matched to a provider yet (a self-hosted instance with no override).
 * - `none`: no usable remote, the user chose no provider for this project, or
 *   resolution failed.
 */
export type ExtensionSourceHost =
  | { status: 'resolved'; provider: ExtensionSourceHostProvider; host: string; path: string }
  | { status: 'unresolved'; host: string; path: string }
  | { status: 'none' };
