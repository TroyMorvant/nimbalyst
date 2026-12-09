import { knownProviderForHost, type ProviderId, type SourceHostResolution } from '../../../shared/sourceHost';
import type { SourceHostProvider } from './SourceHostProvider';

export interface HostAuthProbe {
  isAuthedForHost(host: string): Promise<boolean>;
}

export interface ProviderRegistryDeps {
  detectRemote(workspacePath: string): Promise<{ host: string; path: string } | null>;
  getOverride(workspacePath: string): { provider: ProviderId | 'none'; apiHost?: string } | undefined;
  probes: Partial<Record<ProviderId, HostAuthProbe>>;
  providers: Partial<Record<ProviderId, SourceHostProvider>>;
}

/** Probe order; the first authed provider wins. */
const PROBE_ORDER: ProviderId[] = ['github', 'gitlab'];

export class ProviderRegistry {
  /** Lowercased host -> provider that has a CLI login there, or null if none does. */
  private readonly probeCache = new Map<string, ProviderId | null>();

  constructor(private readonly deps: ProviderRegistryDeps) {}

  async resolve(workspacePath: string, opts: { probe?: boolean } = {}): Promise<SourceHostResolution> {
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

    const known = knownProviderForHost(remote.host);
    if (known) {
      return { status: 'resolved', repo: { provider: known, host: remote.host, path: remote.path } };
    }

    const key = remote.host.toLowerCase();
    let probed: ProviderId | null | undefined = this.probeCache.get(key);
    if (probed === undefined && opts.probe === true) {
      probed = await this.probeHost(remote.host);
      this.probeCache.set(key, probed);
    }
    if (probed) {
      return { status: 'resolved', repo: { provider: probed, host: remote.host, path: remote.path } };
    }
    return { status: 'unresolved', host: remote.host, path: remote.path };
  }

  getProvider(provider: ProviderId): SourceHostProvider {
    const found = this.deps.providers[provider];
    if (!found) throw new Error(`No source-host provider registered for ${provider}`);
    return found;
  }

  clearProbeCache(host?: string): void {
    if (host === undefined) this.probeCache.clear();
    else this.probeCache.delete(host.toLowerCase());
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
