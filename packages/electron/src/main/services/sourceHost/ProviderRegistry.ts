import { knownHost, type ProviderId, type SourceHostResolution } from '../../../shared/sourceHost';
import type { SourceHostProvider } from './SourceHostProvider';

export interface HostAuthProbe {
  isAuthedForHost(host: string): Promise<boolean>;
}

export interface ProviderRegistryDeps {
  detectRemote(workspacePath: string): Promise<{ host: string; path: string } | null>;
  getOverride(workspacePath: string): { provider: ProviderId | 'none'; apiHost?: string } | undefined;
  probes: Partial<Record<ProviderId, HostAuthProbe>>;
  /**
   * Provider factories, called on the first `getProvider()` for that id.
   * Building a provider can need the database, which is not ready when the
   * registry is first used, so nothing is built at construction or in
   * `resolve()`.
   */
  providers: Partial<Record<ProviderId, () => SourceHostProvider>>;
  /**
   * The hostname an SSH alias (`Host github-work` in `~/.ssh/config`) points
   * at, or null. Called only while probing, never on a plain resolve.
   */
  resolveSshHost?: (host: string) => Promise<string | null>;
}

/** A probe result: the provider and API host, or null when nothing matched. */
type ProbedHost = { provider: ProviderId; host: string } | null;

/** Probe order; the first authed provider wins. */
const PROBE_ORDER: ProviderId[] = ['github', 'gitlab'];

export class ProviderRegistry {
  /**
   * Lowercased remote host -> what probing found (after following an SSH
   * alias), or null if nothing matched.
   */
  private readonly probeCache = new Map<string, ProbedHost>();
  private readonly builtProviders = new Map<ProviderId, SourceHostProvider>();

  constructor(private readonly deps: ProviderRegistryDeps) {}

  /**
   * `probe: true` checks an unknown host against each provider's CLI login.
   * `refresh: true` drops the cached probe result for the host first, so a
   * user who just logged in is picked up without a restart.
   */
  async resolve(
    workspacePath: string,
    opts: { probe?: boolean; refresh?: boolean } = {},
  ): Promise<SourceHostResolution> {
    const remote = await this.deps.detectRemote(workspacePath);
    if (!remote) return { status: 'none' };

    const override = this.deps.getOverride(workspacePath);
    if (override) {
      if (override.provider === 'none') return { status: 'none' };
      return {
        status: 'resolved',
        repo: { provider: override.provider, host: override.apiHost ?? remote.host, path: remote.path },
      };
    }

    const known = knownHost(remote.host);
    if (known) {
      return { status: 'resolved', repo: { provider: known.provider, host: known.apiHost, path: remote.path } };
    }

    const key = remote.host.toLowerCase();
    if (opts.refresh === true) this.clearProbeCache(key);
    let probed: ProbedHost | undefined = this.probeCache.get(key);
    if (probed === undefined && opts.probe === true) {
      probed = await this.probeRemoteHost(remote.host);
      this.probeCache.set(key, probed);
    }
    if (probed) {
      return { status: 'resolved', repo: { provider: probed.provider, host: probed.host, path: remote.path } };
    }
    return { status: 'unresolved', host: remote.host, path: remote.path };
  }

  getProvider(provider: ProviderId): SourceHostProvider {
    const built = this.builtProviders.get(provider);
    if (built) return built;
    const factory = this.deps.providers[provider];
    if (!factory) throw new Error(`No source-host provider registered for ${provider}`);
    const created = factory();
    this.builtProviders.set(provider, created);
    return created;
  }

  clearProbeCache(host?: string): void {
    if (host === undefined) this.probeCache.clear();
    else this.probeCache.delete(host.toLowerCase());
  }

  /**
   * Follow an SSH alias to its real hostname, then resolve that: a known host
   * needs no CLI probe, anything else is probed. Falls back to the remote host
   * when there is no alias.
   */
  private async probeRemoteHost(remoteHost: string): Promise<ProbedHost> {
    let host = remoteHost;
    if (this.deps.resolveSshHost) {
      try {
        const real = await this.deps.resolveSshHost(remoteHost);
        if (real && real.toLowerCase() !== remoteHost.toLowerCase()) host = real.toLowerCase();
      } catch {
        // Not an alias we can read; probe the remote host as written.
      }
    }
    const known = knownHost(host);
    if (known) return { provider: known.provider, host: known.apiHost };
    const provider = await this.probeHost(host);
    return provider ? { provider, host } : null;
  }

  private async probeHost(host: string): Promise<ProviderId | null> {
    const results = await Promise.all(
      PROBE_ORDER.map(async (id) => {
        const probe = this.deps.probes[id];
        if (!probe) return false;
        try {
          return await probe.isAuthedForHost(host);
        } catch {
          return false;
        }
      }),
    );
    const index = results.findIndex(Boolean);
    return index === -1 ? null : PROBE_ORDER[index];
  }
}
