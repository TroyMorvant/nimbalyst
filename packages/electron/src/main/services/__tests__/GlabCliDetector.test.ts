// @vitest-environment node

import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock('child_process', () => ({ spawn: spawnMock }));
vi.mock('electron-log/main', () => ({
  default: { scope: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}));

import { GlabCliDetector } from '../GlabCliDetector';

function childReturning(output: { stdout?: string; stderr?: string }, exitCode = 0) {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  queueMicrotask(() => {
    if (output.stdout) child.stdout.emit('data', output.stdout);
    if (output.stderr) child.stderr.emit('data', output.stderr);
    child.emit('close', exitCode);
  });
  return child;
}

function childFailing(code: string) {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  queueMicrotask(() => child.emit('error', Object.assign(new Error(`spawn glab ${code}`), { code })));
  return child;
}

const VERSION = 'glab 1.97.0 (3804f048)\n';
const LOGGED_IN = '  ✓ Logged in to gitlab.com as synthuser (/x/config.yml)\n';

function mockGlab(auth: { stdout?: string; stderr?: string }, authCode = 0) {
  spawnMock.mockImplementation((_cmd: string, args: string[]) =>
    args[0] === '--version' ? childReturning({ stdout: VERSION }) : childReturning(auth, authCode),
  );
}

describe('GlabCliDetector', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it('parses the version and the user from combined output', async () => {
    mockGlab({ stderr: LOGGED_IN });
    const status = await new GlabCliDetector().getStatus('gitlab.com');
    expect(status).toEqual({ installed: true, version: '1.97.0', authed: true, host: 'gitlab.com', user: 'synthuser' });
    const authCall = spawnMock.mock.calls.find((c) => c[1][0] === 'auth');
    expect(authCall?.[1]).toEqual(['auth', 'status', '--hostname', 'gitlab.com']);
    expect(authCall?.[2].shell).toBe(false);
  });

  it('reports not authed when auth status exits 1', async () => {
    mockGlab({ stderr: 'x gitlab.example.com: no token found\n' }, 1);
    const status = await new GlabCliDetector().getStatus('gitlab.example.com');
    expect(status).toEqual({ installed: true, version: '1.97.0', authed: false, host: 'gitlab.example.com', user: undefined });
  });

  it('reports not installed on ENOENT without running auth status', async () => {
    spawnMock.mockImplementation(() => childFailing('ENOENT'));
    const status = await new GlabCliDetector().getStatus('gitlab.com');
    expect(status).toEqual({ installed: false, authed: false });
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('serves a second call within the cache window without spawning, per host', async () => {
    mockGlab({ stdout: LOGGED_IN });
    const detector = new GlabCliDetector();
    await detector.getStatus('gitlab.com');
    const spawns = spawnMock.mock.calls.length;
    await detector.getStatus('gitlab.com');
    expect(spawnMock).toHaveBeenCalledTimes(spawns);
    await detector.getStatus('gl.corp');
    expect(spawnMock.mock.calls.length).toBeGreaterThan(spawns);
  });

  it('dedupes concurrent calls for one host and re-probes after clearCache', async () => {
    mockGlab({ stdout: LOGGED_IN });
    const detector = new GlabCliDetector();
    await Promise.all([detector.getStatus('gitlab.com'), detector.getStatus('gitlab.com')]);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    detector.clearCache('gitlab.com');
    await detector.getStatus('gitlab.com');
    expect(spawnMock).toHaveBeenCalledTimes(4);
  });

  it('isAuthedForHost rejects an invalid host without spawning', async () => {
    expect(await new GlabCliDetector().isAuthedForHost('-oProxyCommand=x')).toBe(false);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('isAuthedForHost reflects the exit code and never throws', async () => {
    const detector = new GlabCliDetector();
    spawnMock.mockImplementation(() => childReturning({}, 0));
    expect(await detector.isAuthedForHost('gitlab.com')).toBe(true);
    spawnMock.mockImplementation(() => childReturning({}, 1));
    expect(await detector.isAuthedForHost('gitlab.com')).toBe(false);
    spawnMock.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(await detector.isAuthedForHost('gitlab.com')).toBe(false);
  });
});
