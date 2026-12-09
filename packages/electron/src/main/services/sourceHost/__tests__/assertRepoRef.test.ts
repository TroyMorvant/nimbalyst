// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { assertRepoRef } from '../assertRepoRef';

describe('assertRepoRef', () => {
  it('accepts github.com, a host with a port, and a multi-segment path', () => {
    expect(() => assertRepoRef({ provider: 'github', host: 'github.com', path: 'o/r' })).not.toThrow();
    expect(() => assertRepoRef({ provider: 'gitlab', host: 'git.corp:8443', path: 'group/sub/app' })).not.toThrow();
  });

  it('rejects a host starting with -', () => {
    expect(() => assertRepoRef({ provider: 'github', host: '-oProxyCommand=x', path: 'o/r' })).toThrow(
      'Invalid source-host repo',
    );
  });

  it.each([
    ['unknown provider', { provider: 'bitbucket', host: 'github.com', path: 'o/r' }],
    ['host with a space', { provider: 'github', host: 'git corp', path: 'o/r' }],
    ['host with a slash', { provider: 'github', host: 'git/corp', path: 'o/r' }],
    ['empty host', { provider: 'github', host: '', path: 'o/r' }],
    ['non-numeric port', { provider: 'github', host: 'git.corp:abc', path: 'o/r' }],
    ['single-segment path', { provider: 'github', host: 'github.com', path: 'repo' }],
    ['empty path segment', { provider: 'github', host: 'github.com', path: 'o//r' }],
    ['trailing slash', { provider: 'github', host: 'github.com', path: 'o/' }],
    ['string instead of object', 'owner/repo'],
    ['null', null],
  ])('rejects %s', (_label, value) => {
    expect(() => assertRepoRef(value)).toThrow('Invalid source-host repo');
  });
});
