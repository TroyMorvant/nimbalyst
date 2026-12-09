# GitLab support via a source-hosting provider abstraction

- Date: 2026-12-09
- Branch: `feature/gitlab-provider` (fork `TroyMorvant/nimbalyst`)
- Upstream issue: nimbalyst/nimbalyst#1488

## Intent

Nimbalyst's source-hosting features (PR review mode, issues panel, tracker overlays and adoption, the issues importer, project-graph, agent prompts) are hard-wired to GitHub and the `gh` CLI. Teams on GitLab (gitlab.com and self-hosted) get none of it, and today a GitLab remote even shows the "GitHub" button and logs `gh` failures.

Goal: **full parity with the GitHub integration for GitLab**, built as a provider-neutral layer so it is a credible upstream contribution, with GitHub becoming one provider and GitLab another.

## Goals

- Every GitHub-backed feature covered in "Design" below (PR mode, issues, tracker overlays and adoption, importer, project-graph, agent prompts) works against GitLab merge requests / issues, on gitlab.com and self-hosted instances.
- One provider-neutral code path: services, IPC, renderer and tracker code talk to a `SourceHostProvider` interface, not to GitHub types.
- The provider is selected per workspace from the remote's host.
- No behavior regression for GitHub users; existing cached data and tracker items keep working.
- Kept separable into reviewable milestones, so it could go upstream later if the user chooses.

## Non-goals

- Bitbucket / Azure DevOps (the interface should not preclude them, nothing more).
- Token-based GitLab auth stored by Nimbalyst. Possible later as a second GitLab transport; out of scope now.
- Collab-server changes.

## Anti-goals (failure even if it "works")

- Nimbalyst storing or seeing a GitLab credential (auth stays inside `glab`, as it stays inside `gh` today).
- Breaking existing users' `github-pr` / `github-issue` tracker items, cached PR/issue rows, settings keys, or the Cmd+U shortcut.
- A copy-pasted second UI for GitLab.
- A single giant upstream PR the maintainer cannot review.

## Constraints (verified in code)

- All GitHub calls go through `GhApiService.ghApi()` → `spawn('gh', ['api', ...])` (`packages/electron/src/main/services/GhApiService.ts:255,608`). REST plus GraphQL for review threads and PR activity.
- The detected remote host is never passed to `gh` (no `--hostname`/`GH_HOST`), so GitHub Enterprise remotes currently hit github.com.
- `parseGitRemoteUrl` (`GitStatusService.ts:1123`) keeps only two path segments; GitLab projects can be `group/sub/.../project`.
- Any remote host currently enables the PR mode button (`NavigationGutter.tsx` gated on `prRemote`).
- PR cache row id is `pr_${owner_repo}_${n}` (`makePrId`, GhApiService.ts:497).
- Tracker overlay types `github-pr` / `github-issue` are builtin YAML types (`runtime/src/plugins/TrackerPlugin/models/builtins/`) persisted as personal tracker items; overlay services reject non-github.com URLs (`GithubPrOverlayService.ts:59`, `GithubIssueOverlayService.ts:58`). A unique index exists on `$.issueUrl` for `type='github-issue'` (migration 0035).
- `pr:open-worktree` fetches `pull/N/head` (`PullRequestHandlers.ts:583`); GitLab uses `merge-requests/N/head`.
- Migrations exist twice: SQLite `.sql` files + `MigrationRunner.ts`, and PGLite DDL in `database/worker.js`. Both must change together.
- The importer extension and project-graph extension spawn `gh` themselves (via utility-process spawn and `PanelHost.exec`), not through GhApiService.
- `glab` 1.97 (verified locally): `glab api` supports `--hostname`, `--paginate`, `graphql`, `--output ndjson`; `glab auth status --hostname`. It has **no `--cache`** (gh's ETag cache) and **one account per host** (no `--user`, unlike `gh auth token --user`).
- Upstream rules: DCO `Signed-off-by` on every commit; gate is `pnpm typecheck && pnpm test:prepush`; changes to `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `patches/` need release-manager review (avoid new deps).

## Approaches considered

1. **Provider abstraction with neutral naming (chosen).** Extract a `SourceHostProvider` interface from GhApiService; GitHub and GitLab implementations; neutral domain types; renderer/tracker code becomes provider-aware. Cleanest and upstreamable; large diff touching most GitHub files.
2. **GitLab service behind the existing GitHub types.** `GlabApiService` mapping GitLab into `PullRequestRow`/`GithubIssueRow`, switched per host in the IPC handlers. Smaller diff, easier fork maintenance, but GitHub shapes leak and upstream acceptance is unlikely.
3. **Separate GitLab UI.** Rejected: duplication.

User picked (1) because the aim includes upstreaming.

**GitLab transport:** user picked the `glab` CLI (mirrors the `gh` model, no stored credential) over a Nimbalyst-stored personal access token.

## Design

### Provider identity and selection

- `ProviderId = 'github' | 'gitlab'`.
- `RepoRef = { provider: ProviderId; host: string; path: string }` replaces the opaque `Remote = "owner/repo"` string. `path` is the full project path (multi-segment for GitLab). A stable string key `provider:host:path` is used where a string is needed. `host` is the **API/web host** (what `--hostname`, web URLs, DB `host` columns and overlay URLs use), not necessarily the host in the git remote. (Decided after builder check.)
- Git host to API host mapping: by default the API host equals the remote host. The per-workspace override (below) can set an explicit API host, which covers SSH aliases (`git@gitlab-work:...`), `ssh.`-prefixed clone hosts and non-default ports. Instances served under a path prefix (`https://example.com/gitlab/`) are out of scope for now; glab's own per-host `api_host` config is not read. (Builder-check decision.)
- `parseGitRemoteUrl` returns the full path (all segments, `.git` stripped); existing GitHub callers get the same `owner/repo` they get today.
- Provider resolution per workspace, in order:
  1. Per-workspace override setting (new `sourceHostOverride`: `{ provider: 'github' | 'gitlab' | 'none'; apiHost?: string }`), exposed in project settings.
  2. Known hosts: `github.com` → github, `gitlab.com` → gitlab.
  3. Unknown host: probe `glab auth status --hostname <host>` and `gh auth status --hostname <host>`; the one that is authenticated for that host wins; result cached per host for the session.
  4. Otherwise `unresolved`: the mode button stays visible exactly as today (user decision: no new restriction), but no `gh`/`glab` command is spawned until the user opens the panel. The panel then shows a prompt to log in with `gh auth login --hostname <host>` or `glab auth login --hostname <host>`, or to set the provider in project settings. This fixes the #1488 log noise without hiding anything. Only an explicit override of `none` hides the button.
- The host is passed to the CLI on every call (`--hostname` for both `gh` and `glab`), which also fixes GitHub Enterprise routing.

### Main process

- `SourceHostProvider` interface: the current public surface of GhApiService and its issue API (list/get/files/commits/checks/conversation/review threads/ file contents/viewer/capabilities/approve/comment/merge; list/get/comments/ timeline/comment/set-state issues), taking `RepoRef` and returning neutral types. Plus `fetchChangeRefspec(number)` for worktree checkout and `buildWebUrl(kind, ref, number)`.
- `GithubProvider`: today's GhApiService logic moved behind the interface, behavior unchanged except `--hostname`.
- `GitlabProvider`: `spawn('glab', ['api', '--hostname', host, ...])`, `NIMBALYST_GLAB_PATH` override (mirrors `NIMBALYST_GH_PATH`). Project id is the URL-encoded full path.
- `CliDetector` generalizes `GhCliDetector`: install/auth status per provider and host; IPC status events carry the provider.
- `ProviderRegistry` resolves workspace → provider (rules above) and replaces `getGithubApiService()` in `GithubServices.ts`.
- Caching: GitHub keeps `gh --cache`. GitLab has no CLI cache; the GitLab provider relies on the existing SQLite row cache plus poll intervals, and adds a small in-memory TTL cache (same TTLs as the gh `--cache` values) for detail fetches to avoid re-spawning on tab switches.
- Accounts: GitHub keeps multi-account selection. GitLab shows the single `glab` account per host; account override UI is hidden for GitLab workspaces.

### Concept mapping (GitLab REST v4 unless noted)

| Neutral concept | GitHub (today) | GitLab |
|---|---|---|
| change request, `number` | PR number | MR `iid` |
| list | `pulls?state&sort=updated` | `projects/:id/merge_requests?state=opened&order_by=updated_at` |
| awaiting my review | `search/issues review-requested:@me` | `merge_requests?reviewer_username=<me>&state=opened` |
| detail | `pulls/{n}` | `merge_requests/:iid` |
| files | `pulls/{n}/files` | `merge_requests/:iid/diffs` |
| commits (+stats) | `pulls/{n}/commits`, `commits/{sha}` | `merge_requests/:iid/commits`, `repository/commits/:sha` |
| checks | check-runs + status | head pipeline + `pipelines/:id/jobs` |
| conversation | issue comments + reviews | `merge_requests/:iid/notes` (non-system) + approvals |
| review threads (resolved) | GraphQL `reviewThreads` | `merge_requests/:iid/discussions` (resolvable notes with `position`) |
| mergeable / state | `mergeable`, `state`, `draft` | `detailed_merge_status`, `state` (opened/closed/merged/locked), `draft` |
| activity time | GraphQL batched | `updated_at` (no GraphQL needed) |
| approve | POST review APPROVE | POST `merge_requests/:iid/approve` |
| comment | POST issue comment | POST `merge_requests/:iid/notes` |
| merge methods | merge/squash/rebase | merge (+`squash=true`); rebase per project `merge_method`; capabilities from `projects/:id` |
| permissions | `repos/{r}.permissions` | `projects/:id` `permissions.project_access/group_access.access_level` (>=30 developer, >=40 maintainer) |
| file contents | `contents/{path}?ref` | `repository/files/:path/raw?ref=` |
| viewer | `user` | `user` |
| worktree fetch | `pull/N/head` | `merge-requests/N/head` |
| issues list/get | `repos/{r}/issues` (minus PRs) | `projects/:id/issues` |
| issue comments | `issues/{n}/comments` | `issues/:iid/notes` (non-system) |
| issue timeline | `issues/{n}/timeline` | system notes + `resource_state_events` + `resource_label_events` |
| set issue state | PATCH `state` | PUT `state_event=close|reopen` |
| web URL | `https://host/o/r/pull/N` | `https://host/path/-/merge_requests/N`, `/-/issues/N` |

### Data model

- Decision: provider-qualified cache keys replace the `provider`/`host` columns and the migration described below. The cache tables are regenerable caches and `github_issues` has an inline `UNIQUE(workspace_id, remote, number)` that would need a table rebuild on SQLite and PGLite; storing `remote` as `cacheRemoteKey(repo)` (the bare path for github.com, `<provider>:<host>:<path>` otherwise) gives the same isolation with no migration. Rows handed to callers keep `remote: repo.path`. The superseded plan was:
- Add `provider` (default `'github'`) and `host` (default `'github.com'`) columns to `pull_requests`, `github_issues`, their poll-state table, and the worktree PR linkage (`pr_provider`, `pr_host`). Backfill defaults, so existing rows remain valid. Uniqueness becomes `(workspace_id, provider, host, remote, number)`; PR row id includes provider and host for new rows.
- Table names are **not** renamed in this work (both SQLite and PGLite would need rename migrations for no user-visible gain); TypeScript names become neutral (`ChangeRequestRow`, `HostedIssueRow`, ...) over the existing tables.
- ~~One new migration in both SQLite and PGLite.~~ Not needed, see the decision above.
- Decision: worktree PR linkage stays keyed by the bare project path (`prRemote`). It is persisted user data and the renderer compares `prRemote` to the path, so a GitLab project and a GitHub repo with the same path can share worktree linkage.

### IPC and renderer

- IPC channel names (`pr:*`, `issue:*`) stay as they are, to keep the diff and preload surface stable; payloads switch from `remote: string` to `RepoRef` and status payloads carry `provider`. `pr:gh-status` is joined by provider-generic `pr:cli-status` (old one kept as an alias until callers move).
- `PullRequestMode` components are renamed to neutral names (`SourceHostPanelShell`, etc.) and read provider-specific labels from a small `providerUi` table: "GitHub"/"GitLab", "Pull request"/"Merge request", "PR"/"MR", "Checks"/"Pipelines", onboarding text (`gh auth login` vs `glab auth login --hostname <host>`), and URL builders replacing the hardcoded github.com URLs (`prFormat.ts`, `issueFormat.ts`, `PullRequestActionError.tsx`).
- Mode button, walkthrough, help and settings titles use the provider label. `ContentMode 'pr-review'`, Cmd+U and settings route ids stay unchanged.
- Settings panel: GitHub accounts as today; GitLab shows `glab` status for the workspace host and the provider override.

### Tracker integration

- New builtin overlay types `gitlab-mr` and `gitlab-issue` alongside the existing `github-pr` / `github-issue`, same fields plus `host`. Existing types are not migrated. Overlay services become provider-aware: URL canonicalization and validation per provider (any host whose provider resolves to gitlab; `/-/merge_requests/N`, `/-/issues/N`).
- New unique index for `type='gitlab-issue'` on `$.issueUrl`, mirroring 0035.
- `githubUrls.ts` → `sourceHostUrls.ts`: parse/build for both providers; `linkedPullRequests` / `linkedIssues` system link keys are reused for MRs.
- Adoption service and `PrTrackerLifecycle` (merge → tracker update) work on both overlay types. MCP overlay tools get GitLab equivalents.

### Extensions

- New bundled `gitlab-issues-importer` extension (sibling, URN scheme `gitlab://host/path#iid`), same SDK importer RPCs, spawning `glab`. Keeping it separate avoids changing the existing extension's manifest/URN contract.
- project-graph: `gitlabAdapter` / `gitlabSource` alongside the GitHub ones, node types `gitlab-mr` / `gitlab-issue`, chosen by the workspace provider.
- How extensions learn the provider: a new read-only extension-host API (in `extension-sdk`) returns the workspace's resolved `RepoRef` (or `unresolved`/`none`) from the main-process `ProviderRegistry`, so extensions honor the override and never disagree with the app. Both importers and project-graph use it instead of parsing `git remote -v` / `gh repo view` themselves. This SDK addition lands in delivery step 1 so step 4 can depend on it. (Builder-check decision: one source of truth beats re-detecting in each extension.)
- Builtin type catalog: `packages/tracker-builtins` builds `builtinCatalog.json` from the builtin YAMLs and is consumed by the collab worker (per its package description). The new `gitlab-mr` / `gitlab-issue` types will appear in that catalog; no collab-server code changes are planned, but it would need noting if this is ever sent upstream. Both types are `sharing: personal`, like the GitHub ones.

### Agent prompts

- `DocumentContextService` and `prFormat` review prompts emit `glab mr view/diff` and `glab issue view` (with `-R host/path`) for GitLab.

### Delivery (milestones on the fork branch, each passing the gate)

User decision (2026-12-09): no upstream PR and no comment on #1488 unless the user explicitly asks. Work lands as commits on `feature/gitlab-provider` in the fork. The milestones below are still kept separable so they could become upstream PRs later.


1. Neutral refactor, no GitLab: interface, `RepoRef`, multi-segment remote parsing, `--hostname` (fixes GHE), provider resolution with lazy CLI calls for unresolved hosts (button stays visible), neutral renderer naming. GitHub behavior otherwise unchanged.
2. GitLab provider + PR/MR mode (main + renderer + migration + worktree).
3. GitLab issues, tracker overlays, adoption, MCP overlay tools.
4. `gitlab-issues-importer` extension and project-graph GitLab sources.
5. Agent prompts, help/walkthrough/docs (`FEATURE_INVENTORY.md`), e2e with a `mock-glab` fixture mirroring `e2e/_fixtures/mock-gh`.


### Testing

- Unit tests per provider with the existing `vi.mock('child_process')` spawn pattern; a shared contract test suite run against both providers' mapping functions using recorded fixture JSON.
- Migration tests for the new columns on both SQLite and PGLite.
- E2E golden path for GitLab with `NIMBALYST_GLAB_PATH` → `mock-glab`.
- Manual verification against gitlab.com with the local `glab` login; a self-hosted instance if one is available (the #1488 reporter offered to test).

### GitHub Enterprise

In scope: delivery step 1 routes every `gh` call to the remote's host via `--hostname`, so GHE API calls stop going to github.com. Out of scope: the other github.com-only GitHub paths (overlay URL validation in `GithubPrOverlayService.ts:59` and its issue twin, GitHub URL builders, the GitHub importer's `parseGithubRemote`, `GH_TOKEN` vs `GH_ENTERPRISE_TOKEN` for pinned accounts). These are pre-existing limitations, unchanged by this work, and are recorded as follow-ups. The GitLab side handles any host from the start. (Builder-check decision: the user asked for GitLab parity, not GHE.)

### Planning scope

The implementation plan covers all five milestones; the goal is a working GitLab integration in the fork. (Builder-check decision.)

## Left to the builder

- Exact neutral type and file names.
- Internal shape of the TTL cache and the host-probe cache.
- How GitLab approval rules / required approvals are surfaced beyond approve/unapprove and approval count.
- Whether GraphQL is used anywhere for GitLab if REST proves too chatty.
- Ordering of work inside each delivery step.
