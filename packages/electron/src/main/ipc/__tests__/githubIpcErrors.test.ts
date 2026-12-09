// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { GhApiError } from '../../services/ghApiHelpers';
import { GlabApiError } from '../../services/glabApiHelpers';
import { ghErrorResponse, sourceHostErrorResponse } from '../githubIpcErrors';

const glab = (stderr: string, exitCode: number | null = 1, hostname = 'gl.corp') =>
  new GlabApiError('glab api projects/x failed', { stderr, exitCode, hostname });

describe('sourceHostErrorResponse', () => {
  it('maps a glab 401 to a login instruction naming the host', () => {
    expect(sourceHostErrorResponse(glab('glab: 401 Unauthorized (HTTP 401)'))).toEqual({
      success: false,
      error: 'glab is not logged in to gl.corp. Run `glab auth login --hostname gl.corp`.',
    });
  });

  it('maps a glab 401 on a mutation to a permission message naming the project and host', () => {
    expect(
      sourceHostErrorResponse(glab('glab: 401 Unauthorized (HTTP 401)'), { action: 'mutation', path: 'team/app' }),
    ).toEqual({
      success: false,
      error:
        'GitLab refused this action: your account may not have permission on team/app ' +
        '(check `glab auth status --hostname gl.corp`).',
    });
  });

  it('keeps the login message for a glab 401 on a read path', () => {
    expect(sourceHostErrorResponse(glab('(HTTP 401)'), { action: 'read' }).error).toBe(
      'glab is not logged in to gl.corp. Run `glab auth login --hostname gl.corp`.',
    );
  });

  it.each([403, 404])('maps a glab %i to a project access message', (status) => {
    expect(sourceHostErrorResponse(glab(`glab: nope (HTTP ${status})`)).error).toBe(
      'Project not found, or your glab login for gl.corp cannot access it. Check `glab auth status --hostname gl.corp`.',
    );
  });

  it('maps a missing binary (exitCode null, ENOENT) to an install message', () => {
    expect(sourceHostErrorResponse(glab('spawn glab ENOENT', null)).error).toBe(
      'glab is not installed. Install it from https://gitlab.com/gitlab-org/cli#installation.',
    );
  });

  it('does not report a missing binary for a null exit without ENOENT (parse error, timeout)', () => {
    const unfinished =
      'glab did not finish for gl.corp (timed out or produced no usable output). ' +
      'Try again; for very large projects use the Open filter.';
    expect(sourceHostErrorResponse(glab('', null)).error).toBe(unfinished);
    expect(sourceHostErrorResponse(glab('timed out', null)).error).toBe(unfinished);
    // A parse error carries no host; show its own message, never "exit null".
    const parse = new GlabApiError('Failed to parse glab ndjson line 3', {});
    expect(sourceHostErrorResponse(parse).error).toBe('Failed to parse glab ndjson line 3');
  });

  it('falls back to message and stderr, or the exit code when stderr is empty', () => {
    expect(sourceHostErrorResponse(glab('boom\n')).error).toBe('glab api projects/x failed: boom');
    expect(sourceHostErrorResponse(glab('', 2)).error).toBe('glab api projects/x failed: exit 2');
  });

  it('keeps GitHub errors byte-identical, including the workflow-scope recovery', () => {
    const notFound = new GhApiError('gh api failed', 'HTTP 404', 1, 'github.com');
    expect(sourceHostErrorResponse(notFound)).toEqual(ghErrorResponse(notFound));
    expect(sourceHostErrorResponse(notFound).error).toBe(
      'Repository not found, or the active GitHub CLI account cannot access it. ' +
        'Check `gh auth status` and switch accounts with `gh auth switch` if needed.',
    );
    const scope = new GhApiError(
      'gh api failed',
      'refusing to allow an OAuth App to create or update workflow `.github/x.yml` without `workflow` scope',
      1,
      'github.com',
    );
    expect(sourceHostErrorResponse(scope).error).toMatch(/lacks the `workflow` scope/);
  });

  it('passes other errors through by message', () => {
    expect(sourceHostErrorResponse(new Error('plain'))).toEqual({ success: false, error: 'plain' });
    expect(sourceHostErrorResponse('x').error).toBe('Unknown error');
  });
});

describe('sourceHostErrorResponse for a failed glab OAuth refresh', () => {
  it('asks the user to sign in to glab again instead of showing raw OAuth text', () => {
    const error = new GlabApiError('glab api projects/x failed', {
      stderr: 'ERROR Oauth2: "invalid_grant" "The provided authorization grant is invalid, expired, revoked".',
      exitCode: 1,
      hostname: 'gitlab.com',
    });
    expect(sourceHostErrorResponse(error).error).toBe(
      'glab could not refresh its GitLab sign-in for gitlab.com. Run `glab auth login --hostname gitlab.com`.',
    );
  });
});
