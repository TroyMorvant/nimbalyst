// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: mocks.spawn,
}));

import { parseSshConfigHostname, resolveSshHostAlias } from '../sshHostAlias';

describe('parseSshConfigHostname', () => {
  it('reads the hostname line of `ssh -G` output', () => {
    const output = 'user git\nhostname GitHub.com\nport 22\nidentityfile ~/.ssh/id_work\n';
    expect(parseSshConfigHostname(output)).toBe('github.com');
  });

  it('returns null when there is no hostname line or the value is not a plain host', () => {
    expect(parseSshConfigHostname('user git\nport 22\n')).toBeNull();
    expect(parseSshConfigHostname('hostname -oProxyCommand=x\n')).toBeNull();
    expect(parseSshConfigHostname('')).toBeNull();
  });
});

describe('resolveSshHostAlias', () => {
  it('rejects a host that is not a plain hostname without spawning', async () => {
    expect(await resolveSshHostAlias('-oProxyCommand=x')).toBeNull();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});
