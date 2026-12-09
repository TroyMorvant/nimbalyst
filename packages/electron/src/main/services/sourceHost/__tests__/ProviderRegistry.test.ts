// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { ProviderRegistry } from '../ProviderRegistry';
import type { SourceHostProvider } from '../SourceHostProvider';
import type { ProviderId } from '../../../../shared/sourceHost';

function makeRegistry(opts: {
  remote?: { host: string; path: string } | null;
  override?: { provider: ProviderId | 'none'; apiHost?: string };
  github?: boolean;
  gitlab?: boolean;
}) {
  const githubProbe = vi.fn(async () => opts.github ?? false);
  const gitlabProbe = vi.fn(async () => opts.gitlab ?? false);
  const registry = new ProviderRegistry({
    detectRemote: async () => (opts.remote === undefined ? { host: 'git.corp', path: 'team/app' } : opts.remote),
    getOverride: () => opts.override,
    probes: {
      github: { isAuthedForHost: githubProbe },
      gitlab: { isAuthedForHost: gitlabProbe },
    },
    providers: {},
  });
  return { registry, githubProbe, gitlabProbe };
}

describe('ProviderRegistry.resolve', () => {
  it('returns unresolved for an unknown host without probing when probe is not requested', async () => {
    const { registry, githubProbe, gitlabProbe } = makeRegistry({ github: true });
    expect(await registry.resolve('/ws')).toEqual({ status: 'unresolved', host: 'git.corp', path: 'team/app' });
    expect(githubProbe).not.toHaveBeenCalled();
    expect(gitlabProbe).not.toHaveBeenCalled();
  });

  it('probes on demand, caches a positive result per host, and serves later non-probe calls from cache', async () => {
    const { registry, githubProbe } = makeRegistry({ github: true });
    const expected = { status: 'resolved', repo: { provider: 'github', host: 'git.corp', path: 'team/app' } };
    expect(await registry.resolve('/ws', { probe: true })).toEqual(expected);
    expect(await registry.resolve('/ws')).toEqual(expected);
    expect(githubProbe).toHaveBeenCalledTimes(1);
  });

  it('prefers github over gitlab when both probes succeed', async () => {
    const { registry } = makeRegistry({ github: true, gitlab: true });
    const res = await registry.resolve('/ws', { probe: true });
    expect(res).toMatchObject({ status: 'resolved', repo: { provider: 'github' } });
  });

  it('resolves gitlab when only the gitlab probe succeeds', async () => {
    const { registry } = makeRegistry({ gitlab: true });
    const res = await registry.resolve('/ws', { probe: true });
    expect(res).toMatchObject({ status: 'resolved', repo: { provider: 'gitlab' } });
  });

  it('caches a negative probe result until clearProbeCache(host) is called', async () => {
    const { registry, githubProbe, gitlabProbe } = makeRegistry({});
    expect(await registry.resolve('/ws', { probe: true })).toMatchObject({ status: 'unresolved' });
    expect(await registry.resolve('/ws', { probe: true })).toMatchObject({ status: 'unresolved' });
    expect(githubProbe).toHaveBeenCalledTimes(1);
    expect(gitlabProbe).toHaveBeenCalledTimes(1);

    registry.clearProbeCache('GIT.corp');
    await registry.resolve('/ws', { probe: true });
    expect(githubProbe).toHaveBeenCalledTimes(2);
    expect(gitlabProbe).toHaveBeenCalledTimes(2);
  });

  it('refresh: true re-runs the probe for a host whose negative result is cached', async () => {
    const { registry, githubProbe, gitlabProbe } = makeRegistry({});
    expect(await registry.resolve('/ws', { probe: true })).toMatchObject({ status: 'unresolved' });
    expect(githubProbe).toHaveBeenCalledTimes(1);

    // The user logs in, then presses Recheck.
    githubProbe.mockResolvedValue(true);
    expect(await registry.resolve('/ws', { probe: true, refresh: true })).toEqual({
      status: 'resolved',
      repo: { provider: 'github', host: 'git.corp', path: 'team/app' },
    });
    expect(githubProbe).toHaveBeenCalledTimes(2);
    expect(gitlabProbe).toHaveBeenCalledTimes(2);
  });

  it('clearProbeCache() with no argument clears every host', async () => {
    const { registry, githubProbe } = makeRegistry({});
    await registry.resolve('/ws', { probe: true });
    registry.clearProbeCache();
    await registry.resolve('/ws', { probe: true });
    expect(githubProbe).toHaveBeenCalledTimes(2);
  });

  it('uses the override provider and apiHost without probing', async () => {
    const { registry, githubProbe, gitlabProbe } = makeRegistry({
      remote: { host: 'gitlab-work', path: 'g/p' },
      override: { provider: 'gitlab', apiHost: 'gl.corp' },
    });
    expect(await registry.resolve('/ws', { probe: true })).toEqual({
      status: 'resolved',
      repo: { provider: 'gitlab', host: 'gl.corp', path: 'g/p' },
    });
    expect(githubProbe).not.toHaveBeenCalled();
    expect(gitlabProbe).not.toHaveBeenCalled();
  });

  it('uses the remote host when the override has no apiHost', async () => {
    const { registry } = makeRegistry({ override: { provider: 'gitlab' } });
    expect(await registry.resolve('/ws')).toEqual({
      status: 'resolved',
      repo: { provider: 'gitlab', host: 'git.corp', path: 'team/app' },
    });
  });

  it('returns none for an override of none', async () => {
    const { registry } = makeRegistry({ override: { provider: 'none' } });
    expect(await registry.resolve('/ws')).toEqual({ status: 'none' });
  });

  it('returns none when there is no remote', async () => {
    const { registry } = makeRegistry({ remote: null });
    expect(await registry.resolve('/ws')).toEqual({ status: 'none' });
  });

  it('resolves github.com without probing', async () => {
    const { registry, githubProbe, gitlabProbe } = makeRegistry({ remote: { host: 'github.com', path: 'o/r' } });
    expect(await registry.resolve('/ws', { probe: true })).toEqual({
      status: 'resolved',
      repo: { provider: 'github', host: 'github.com', path: 'o/r' },
    });
    expect(githubProbe).not.toHaveBeenCalled();
    expect(gitlabProbe).not.toHaveBeenCalled();
  });
});

describe('ProviderRegistry.getProvider', () => {
  it('returns a registered provider and throws for a missing one', () => {
    const github = { id: 'github' } as SourceHostProvider;
    const registry = new ProviderRegistry({
      detectRemote: async () => null,
      getOverride: () => undefined,
      probes: {},
      providers: { github: () => github },
    });
    expect(registry.getProvider('github')).toBe(github);
    expect(() => registry.getProvider('gitlab')).toThrow('No source-host provider registered for gitlab');
  });

  it('builds a provider only on the first getProvider call, never during construction or resolve', async () => {
    const github = { id: 'github' } as SourceHostProvider;
    const factory = vi.fn(() => github);
    const registry = new ProviderRegistry({
      detectRemote: async () => ({ host: 'github.com', path: 'o/r' }),
      getOverride: () => undefined,
      probes: {},
      providers: { github: factory },
    });
    await registry.resolve('/ws', { probe: true });
    expect(factory).not.toHaveBeenCalled();
    expect(registry.getProvider('github')).toBe(github);
    expect(registry.getProvider('github')).toBe(github);
    expect(factory).toHaveBeenCalledTimes(1);
  });
});
