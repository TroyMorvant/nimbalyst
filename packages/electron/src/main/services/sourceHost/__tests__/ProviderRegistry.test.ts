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
  sshHostname?: string | null;
}) {
  const githubProbe = vi.fn(async () => opts.github ?? false);
  const gitlabProbe = vi.fn(async () => opts.gitlab ?? false);
  const resolveSshHost = vi.fn(async (_host: string): Promise<string | null> => opts.sshHostname ?? null);
  const registry = new ProviderRegistry({
    resolveSshHost,
    detectRemote: async () => (opts.remote === undefined ? { host: 'git.corp', path: 'team/app' } : opts.remote),
    getOverride: () => opts.override,
    probes: {
      github: { isAuthedForHost: githubProbe },
      gitlab: { isAuthedForHost: gitlabProbe },
    },
    providers: {},
  });
  return { registry, githubProbe, gitlabProbe, resolveSshHost };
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

describe('ProviderRegistry.resolve with SSH host aliases', () => {
  it('resolves ssh.github.com to github.com without probing or reading the SSH config', async () => {
    const { registry, githubProbe, resolveSshHost } = makeRegistry({ remote: { host: 'ssh.github.com', path: 'o/r' } });
    expect(await registry.resolve('/ws')).toEqual({
      status: 'resolved',
      repo: { provider: 'github', host: 'github.com', path: 'o/r' },
    });
    expect(githubProbe).not.toHaveBeenCalled();
    expect(resolveSshHost).not.toHaveBeenCalled();
  });

  it('resolves altssh.gitlab.com to gitlab.com without probing', async () => {
    const { registry, resolveSshHost } = makeRegistry({ remote: { host: 'altssh.gitlab.com', path: 'g/p' } });
    expect(await registry.resolve('/ws')).toEqual({
      status: 'resolved',
      repo: { provider: 'gitlab', host: 'gitlab.com', path: 'g/p' },
    });
    expect(resolveSshHost).not.toHaveBeenCalled();
  });

  it('stays unresolved for an alias without probe and never reads the SSH config', async () => {
    const { registry, resolveSshHost, githubProbe } = makeRegistry({
      remote: { host: 'github-work', path: 'org/repo' },
      sshHostname: 'github.com',
    });
    expect(await registry.resolve('/ws')).toEqual({ status: 'unresolved', host: 'github-work', path: 'org/repo' });
    expect(resolveSshHost).not.toHaveBeenCalled();
    expect(githubProbe).not.toHaveBeenCalled();
  });

  it('resolves an SSH alias of github.com to github with github.com as the API host when probing', async () => {
    const { registry, resolveSshHost, githubProbe, gitlabProbe } = makeRegistry({
      remote: { host: 'github-work', path: 'org/repo' },
      sshHostname: 'github.com',
    });
    const expected = { status: 'resolved', repo: { provider: 'github', host: 'github.com', path: 'org/repo' } };
    expect(await registry.resolve('/ws', { probe: true })).toEqual(expected);
    expect(resolveSshHost).toHaveBeenCalledWith('github-work');
    expect(githubProbe).not.toHaveBeenCalled();
    expect(gitlabProbe).not.toHaveBeenCalled();

    // Cached with the probe result: a later non-probing call is served from cache.
    expect(await registry.resolve('/ws')).toEqual(expected);
    expect(resolveSshHost).toHaveBeenCalledTimes(1);
  });

  it('probes the real hostname of an alias that points at an unknown host', async () => {
    const { registry, githubProbe, gitlabProbe } = makeRegistry({
      remote: { host: 'work-gl', path: 'g/p' },
      sshHostname: 'gl.corp',
      gitlab: true,
    });
    expect(await registry.resolve('/ws', { probe: true })).toEqual({
      status: 'resolved',
      repo: { provider: 'gitlab', host: 'gl.corp', path: 'g/p' },
    });
    expect(githubProbe).toHaveBeenCalledWith('gl.corp');
    expect(gitlabProbe).toHaveBeenCalledWith('gl.corp');
  });

  it('probes the original host when the SSH config gives no other hostname', async () => {
    const { registry, githubProbe } = makeRegistry({ sshHostname: null, github: true });
    expect(await registry.resolve('/ws', { probe: true })).toEqual({
      status: 'resolved',
      repo: { provider: 'github', host: 'git.corp', path: 'team/app' },
    });
    expect(githubProbe).toHaveBeenCalledWith('git.corp');
  });

  it('refresh re-reads the SSH alias', async () => {
    const { registry, resolveSshHost } = makeRegistry({});
    await registry.resolve('/ws', { probe: true });
    await registry.resolve('/ws', { probe: true });
    expect(resolveSshHost).toHaveBeenCalledTimes(1);
    resolveSshHost.mockResolvedValue('github.com');
    expect(await registry.resolve('/ws', { probe: true, refresh: true })).toMatchObject({
      status: 'resolved',
      repo: { provider: 'github', host: 'github.com' },
    });
    expect(resolveSshHost).toHaveBeenCalledTimes(2);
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
