// Provider-neutral source-host types and URL helpers.
// Pure TypeScript: shared by main and renderer, so no Node or DOM imports.

export type ProviderId = 'github' | 'gitlab';

/** `host` is the API/web host, lowercased. `path` is the full project path, without `.git`. */
export interface RepoRef {
  provider: ProviderId;
  host: string;
  path: string;
}

/** Keys are case-insensitive on host and path and scoped by provider. */
export function repoRefKey(ref: RepoRef): string {
  return `${ref.provider}:${ref.host.toLowerCase()}:${ref.path.toLowerCase()}`;
}

/**
 * Public hosts and the SSH-over-443 endpoints that serve them. A remote on
 * `ssh.github.com` is a github.com repo, so the API host is github.com.
 */
const KNOWN_HOSTS: Record<string, { provider: ProviderId; apiHost: string }> = {
  'github.com': { provider: 'github', apiHost: 'github.com' },
  'ssh.github.com': { provider: 'github', apiHost: 'github.com' },
  'gitlab.com': { provider: 'gitlab', apiHost: 'gitlab.com' },
  'altssh.gitlab.com': { provider: 'gitlab', apiHost: 'gitlab.com' },
};

/** The provider and API host for a known public host, or null. */
export function knownHost(host: string): { provider: ProviderId; apiHost: string } | null {
  const known = KNOWN_HOSTS[host.toLowerCase()];
  return known ? { ...known } : null;
}

export function knownProviderForHost(host: string): ProviderId | null {
  return knownHost(host)?.provider ?? null;
}

export type SourceHostResolution =
  | { status: 'resolved'; repo: RepoRef }
  | { status: 'unresolved'; host: string; path: string }
  | { status: 'none' };

export type WebUrlKind = 'change' | 'issue' | 'repo';

export function buildWebUrl(ref: RepoRef, kind: WebUrlKind, number?: number): string {
  const base = `https://${ref.host}/${ref.path}`;
  if (kind === 'repo') {
    return base;
  }
  if (ref.provider === 'github') {
    return kind === 'change' ? `${base}/pull/${number}` : `${base}/issues/${number}`;
  }
  return kind === 'change' ? `${base}/-/merge_requests/${number}` : `${base}/-/issues/${number}`;
}

/**
 * Web link for a change from its cached raw payload. GitHub rows carry
 * `html_url`; GitLab rows get `html_url` from `web_url` when mapped, but rows
 * cached before that may only have `web_url`. Builds the link when neither is set.
 */
export function changeWebUrl(raw: unknown, ref: RepoRef, number: number): string {
  const r = raw && typeof raw === 'object' ? (raw as { html_url?: unknown; web_url?: unknown }) : null;
  if (typeof r?.html_url === 'string') return r.html_url;
  if (typeof r?.web_url === 'string') return r.web_url;
  return buildWebUrl(ref, 'change', number);
}

export interface ProviderUiLabels {
  providerName: string;
  changeName: string;
  changeNamePlural: string;
  changeShort: string;
  checksName: string;
  /** Prefix before a change number: GitHub `#7`, GitLab `!7`. */
  changeNumberPrefix: '#' | '!';
  /** Label for the link that opens a change or issue on the provider's site. */
  openOnLabel: string;
  cliName: 'gh' | 'glab';
  loginCommand(host: string): string;
}

export const PROVIDER_UI: Record<ProviderId, ProviderUiLabels> = {
  github: {
    providerName: 'GitHub',
    changeName: 'Pull request',
    changeNamePlural: 'Pull requests',
    changeShort: 'PR',
    checksName: 'Checks',
    changeNumberPrefix: '#',
    openOnLabel: 'Open on GitHub',
    cliName: 'gh',
    loginCommand: (host) => `gh auth login --hostname ${host}`,
  },
  gitlab: {
    providerName: 'GitLab',
    changeName: 'Merge request',
    changeNamePlural: 'Merge requests',
    changeShort: 'MR',
    checksName: 'Pipelines',
    changeNumberPrefix: '!',
    openOnLabel: 'Open on GitLab',
    cliName: 'glab',
    loginCommand: (host) => `glab auth login --hostname ${host}`,
  },
};
