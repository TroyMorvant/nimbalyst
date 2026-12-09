/** Shared lazy wiring for the PR and issue handlers. */

import { getDatabase } from '../database/initialize';
import { getEffectiveGhAccount, getSourceHostOverride } from '../utils/store';
import { GhApiService } from './GhApiService';
import { ghCliDetector } from './GhCliDetector';
import { glabCliDetector } from './GlabCliDetector';
import { GlabApiService } from './GlabApiService';
import { GitStatusService } from './GitStatusService';
import { ProviderRegistry } from './sourceHost/ProviderRegistry';
import { resolveSshHostAlias } from './sourceHost/sshHostAlias';
import { createGithubIssuesStore, type GithubIssuesStore } from './GithubIssuesStore';
import {
  getPullRequestPollScheduler,
  initPullRequestPollScheduler,
  type PullRequestPollScheduler,
} from './PullRequestPollScheduler';
import { createPullRequestsStore, type PullRequestsStore } from './PullRequestsStore';

let pullRequestsStore: PullRequestsStore | null = null;
let githubIssuesStore: GithubIssuesStore | null = null;
let apiService: GhApiService | null = null;
let glabService: GlabApiService | null = null;
let providerRegistry: ProviderRegistry | null = null;

function database() {
  const db = getDatabase();
  if (!db) throw new Error('Database not initialized');
  return db;
}

export function getGithubPullRequestsStore(): PullRequestsStore {
  if (!pullRequestsStore) pullRequestsStore = createPullRequestsStore(database());
  return pullRequestsStore;
}

export function getGithubIssuesStore(): GithubIssuesStore {
  if (!githubIssuesStore) githubIssuesStore = createGithubIssuesStore(database());
  return githubIssuesStore;
}

export function getGithubApiService(): GhApiService {
  if (!apiService) {
    apiService = new GhApiService(
      getGithubPullRequestsStore(),
      (workspacePath) => getEffectiveGhAccount(workspacePath),
      getGithubIssuesStore(),
    );
  }
  return apiService;
}

export function getGitlabApiService(): GlabApiService {
  if (!glabService) {
    glabService = new GlabApiService(getGithubPullRequestsStore(), getGithubIssuesStore());
  }
  return glabService;
}

export function getProviderRegistry(): ProviderRegistry {
  if (!providerRegistry) {
    const gitStatusService = new GitStatusService();
    providerRegistry = new ProviderRegistry({
      detectRemote: (workspacePath) => gitStatusService.detectSourceRemote(workspacePath),
      getOverride: getSourceHostOverride,
      probes: { github: ghCliDetector, gitlab: glabCliDetector },
      resolveSshHost: resolveSshHostAlias,
      // Built on first use: GhApiService needs the database, which may not
      // be initialized when the registry is first asked to resolve.
      providers: {
        github: () => getGithubApiService(),
        gitlab: () => getGitlabApiService(),
      },
    });
  }
  return providerRegistry;
}

export function getGithubPollScheduler(): PullRequestPollScheduler {
  return initPullRequestPollScheduler((provider) => getProviderRegistry().getProvider(provider));
}

export function stopGithubPollScheduler(): void {
  getPullRequestPollScheduler()?.stopAll();
}
