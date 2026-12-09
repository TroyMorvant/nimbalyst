// @vitest-environment node

import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock('child_process', () => ({ spawn: spawnMock }));
vi.mock('electron-log/main', () => ({
  default: { scope: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));

import {
  GlabApiError,
  TtlCache,
  buildGlabArgs,
  glabCommand,
  parseNdjson,
  projectId,
  spawnGlabApi,
} from '../glabApiHelpers';

function childReturning(stdout: string, exitCode = 0) {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  queueMicrotask(() => {
    child.stdout.emit('data', stdout);
    child.emit('close', exitCode);
  });
  return child;
}

describe('buildGlabArgs', () => {
  it('builds a paginated GET with ndjson output', () => {
    expect(
      buildGlabArgs('gitlab.com', 'projects/a%2Fb/merge_requests?state=opened', { paginate: true }),
    ).toEqual([
      'api', '--hostname', 'gitlab.com', '--paginate', '--output', 'ndjson',
      'projects/a%2Fb/merge_requests?state=opened',
    ]);
  });

  it('sends string fields with -f on POST', () => {
    expect(buildGlabArgs('gitlab.com', 'x', { method: 'POST', fields: { body: 'hi' } })).toEqual([
      'api', '--hostname', 'gitlab.com', '-X', 'POST', '-f', 'body=hi', 'x',
    ]);
  });

  it('sends boolean fields with -F on PUT', () => {
    expect(buildGlabArgs('gitlab.com', 'x', { method: 'PUT', fields: { squash: true } })).toEqual([
      'api', '--hostname', 'gitlab.com', '-X', 'PUT', '-F', 'squash=true', 'x',
    ]);
  });

  it('throws when fields are given without a method', () => {
    expect(() => buildGlabArgs('gitlab.com', 'x', { fields: { a: 'b' } })).toThrow();
  });
});

describe('projectId', () => {
  it('encodes slashes', () => {
    expect(projectId('a/b/c')).toBe('a%2Fb%2Fc');
  });
});

describe('parseNdjson', () => {
  it('parses lines and ignores blanks', () => {
    expect(parseNdjson('{"a":1}\n\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('throws GlabApiError with a truncated line on bad input', () => {
    const bad = 'x'.repeat(500);
    try {
      parseNdjson(bad);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(GlabApiError);
      expect((e as Error).message).toContain('x'.repeat(200));
      expect((e as Error).message).not.toContain('x'.repeat(201));
    }
  });
});

describe('GlabApiError', () => {
  it('parses status from stderr', () => {
    const e = new GlabApiError('boom', {
      stderr: 'glab: 404 Not found (HTTP 404)', stdout: '', exitCode: 1, hostname: 'gitlab.com',
    });
    expect(e.status).toBe(404);
    expect(e.hostname).toBe('gitlab.com');
    expect(e.exitCode).toBe(1);
  });

  it('parses status from stdout JSON message', () => {
    const e = new GlabApiError('boom', {
      stderr: '', stdout: '{"message":"403 Forbidden"}', exitCode: 1, hostname: 'h',
    });
    expect(e.status).toBe(403);
  });

  it('has null status when nothing matches', () => {
    expect(new GlabApiError('x', { stderr: 'oops', exitCode: null, hostname: 'h' }).status).toBeNull();
  });
});

describe('TtlCache', () => {
  it('expires entries and clears by prefix', () => {
    let t = 1000;
    const c = new TtlCache(() => t);
    c.set('a:1', 'x', 100);
    c.set('b:1', 'y', 100);
    expect(c.get('a:1')).toBe('x');
    t = 1101;
    expect(c.get('a:1')).toBeUndefined();
    c.set('a:2', 'x', 100);
    c.set('b:2', 'y', 100);
    c.clear('a:');
    expect(c.get('a:2')).toBeUndefined();
    expect(c.get('b:2')).toBe('y');
    c.clear();
    expect(c.get('b:2')).toBeUndefined();
  });
});

describe('spawnGlabApi', () => {
  beforeEach(() => spawnMock.mockReset());

  it('spawns without a shell, with enhanced PATH, and returns output', async () => {
    spawnMock.mockReturnValue(childReturning('{"ok":true}'));
    const args = ['api', '--hostname', 'gitlab.com', 'user'];
    const res = await spawnGlabApi(args, 'gitlab.com');
    expect(res).toEqual({ stdout: '{"ok":true}', stderr: '', exitCode: 0 });
    const [cmd, passedArgs, opts] = spawnMock.mock.calls[0];
    expect(cmd).toBe(glabCommand());
    expect(passedArgs).toEqual(args);
    expect(opts.shell).toBe(false);
    expect(opts.timeout).toBe(30_000);
    expect(opts.env.NO_COLOR).toBe('1');
    expect(opts.env.PATH).toContain('/opt/homebrew/bin');
  });

  it('rejects args that do not name the host', async () => {
    await expect(spawnGlabApi(['api', 'user'], 'gitlab.com')).rejects.toThrow(/--hostname/);
  });

  it('resolves with exitCode null on spawn error', async () => {
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => child.emit('error', new Error('ENOENT')));
    spawnMock.mockReturnValue(child);
    const res = await spawnGlabApi(['api', '--hostname', 'h', 'user'], 'h');
    expect(res.exitCode).toBeNull();
    expect(res.stderr).toBe('ENOENT');
  });
});
