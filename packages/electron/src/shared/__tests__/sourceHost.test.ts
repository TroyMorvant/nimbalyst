// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { buildWebUrl, changeWebUrl, repoRefKey, knownHost, knownProviderForHost, PROVIDER_UI } from '../sourceHost';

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
  it('maps only the two public hosts and their SSH-over-443 aliases', () => {
    expect(knownProviderForHost('GitHub.com')).toBe('github');
    expect(knownProviderForHost('gitlab.com')).toBe('gitlab');
    expect(knownProviderForHost('git.corp.example')).toBeNull();
    expect(knownHost('ssh.github.com')).toEqual({ provider: 'github', apiHost: 'github.com' });
    expect(knownHost('altssh.gitlab.com')).toEqual({ provider: 'gitlab', apiHost: 'gitlab.com' });
    expect(knownHost('GitHub.com')).toEqual({ provider: 'github', apiHost: 'github.com' });
    expect(knownHost('git.corp.example')).toBeNull();
  });
  it('login command names the host', () => {
    expect(PROVIDER_UI.gitlab.loginCommand('gl.corp')).toBe('glab auth login --hostname gl.corp');
  });
  it('prefixes change numbers and names the open-on link per provider', () => {
    expect(PROVIDER_UI.github.changeNumberPrefix).toBe('#');
    expect(PROVIDER_UI.gitlab.changeNumberPrefix).toBe('!');
    expect(PROVIDER_UI.github.openOnLabel).toBe('Open on GitHub');
    expect(PROVIDER_UI.gitlab.openOnLabel).toBe('Open on GitLab');
  });
  it('takes the change web link from html_url, then web_url, then builds it', () => {
    expect(changeWebUrl({ html_url: 'https://github.com/Acme/App/pull/7' }, gh, 7)).toBe('https://github.com/Acme/App/pull/7');
    expect(changeWebUrl({ web_url: 'https://gitlab.example.com/grp/sub/proj/-/merge_requests/7' }, gl, 7))
      .toBe('https://gitlab.example.com/grp/sub/proj/-/merge_requests/7');
    expect(changeWebUrl({}, gl, 9)).toBe('https://gitlab.example.com/grp/sub/proj/-/merge_requests/9');
    expect(changeWebUrl(null, gh, 9)).toBe('https://github.com/Acme/App/pull/9');
  });
});
