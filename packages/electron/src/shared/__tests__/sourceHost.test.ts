// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { buildWebUrl, repoRefKey, knownProviderForHost, PROVIDER_UI } from '../sourceHost';

describe('sourceHost', () => {
  const gh = { provider: 'github', host: 'github.com', path: 'Acme/App' } as const;
  const gl = { provider: 'gitlab', host: 'gitlab.example.com', path: 'grp/sub/proj' } as const;
  it('builds provider web URLs', () => {
    expect(buildWebUrl(gh, 'change', 7)).toBe('https://github.com/Acme/App/pull/7');
    expect(buildWebUrl(gh, 'issue', 3)).toBe('https://github.com/Acme/App/issues/3');
    expect(buildWebUrl(gl, 'change', 7)).toBe('https://gitlab.example.com/grp/sub/proj/-/merge_requests/7');
    expect(buildWebUrl(gl, 'issue', 3)).toBe('https://gitlab.example.com/grp/sub/proj/-/issues/3');
    expect(buildWebUrl(gl, 'repo')).toBe('https://gitlab.example.com/grp/sub/proj');
  });
  it('keys are case-insensitive and provider-scoped', () => {
    expect(repoRefKey(gh)).toBe('github:github.com:acme/app');
    expect(repoRefKey({ ...gh, provider: 'gitlab' })).not.toBe(repoRefKey(gh));
  });
  it('maps only the two public hosts', () => {
    expect(knownProviderForHost('GitHub.com')).toBe('github');
    expect(knownProviderForHost('gitlab.com')).toBe('gitlab');
    expect(knownProviderForHost('git.corp.example')).toBeNull();
  });
  it('login command names the host', () => {
    expect(PROVIDER_UI.gitlab.loginCommand('gl.corp')).toBe('glab auth login --hostname gl.corp');
  });
});
