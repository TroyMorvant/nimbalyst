import { GhApiError, getWorkflowScopeRecoveryMessage } from '../services/GhApiService';
import { GlabApiError } from '../services/glabApiHelpers';

export interface IPCResponse<T> {
  success: boolean;
  error?: string;
  data?: T;
}

export function errorResponse(error: unknown): IPCResponse<never> {
  const message = error instanceof Error ? error.message : 'Unknown error';
  return { success: false, error: message };
}

/**
 * What the failing call was doing. GitLab answers 401 both for a missing login
 * and for "you may not do this" on a mutation (e.g. accepting a merge request
 * under branch protection), so mutation handlers pass `action: 'mutation'` and
 * the project path to get a permission message instead of a login prompt.
 */
export type SourceHostErrorContext = { action: 'read' } | { action: 'mutation'; path: string };

function glabErrorResponse(error: GlabApiError, context?: SourceHostErrorContext): IPCResponse<never> {
  const stderr = error.stderr.trim();
  const host = error.hostname;
  // spawnGlabApi reports a missing binary as exitCode null with the spawn
  // error message ("spawn glab ENOENT") as stderr.
  if (error.exitCode === null && /ENOENT/.test(stderr)) {
    return {
      success: false,
      error: 'glab is not installed. Install it from https://gitlab.com/gitlab-org/cli#installation.',
    };
  }
  // glab could not refresh its OAuth sign-in (GlabApiService already retried once
  // in case another glab process had just refreshed it).
  if (/invalid_grant/i.test(stderr) || /invalid_grant/i.test(error.stdout)) {
    return {
      success: false,
      error: `glab could not refresh its GitLab sign-in for ${host}. Run \`glab auth login --hostname ${host}\`.`,
    };
  }
  if (error.status === 401 && context?.action === 'mutation') {
    return {
      success: false,
      error:
        `GitLab refused this action: your account may not have permission on ${context.path} ` +
        `(check \`glab auth status --hostname ${host}\`).`,
    };
  }
  if (error.status === 401) {
    return {
      success: false,
      error: `glab is not logged in to ${host}. Run \`glab auth login --hostname ${host}\`.`,
    };
  }
  if (error.status === 403 || error.status === 404) {
    return {
      success: false,
      error:
        `Project not found, or your glab login for ${host} cannot access it. ` +
        `Check \`glab auth status --hostname ${host}\`.`,
    };
  }
  if (error.exitCode === null) {
    // No exit code without ENOENT: glab was killed by the spawn timeout or its
    // output could not be used. A parse error carries no host; its own message
    // says what went wrong.
    if (!host) return { success: false, error: error.message };
    return {
      success: false,
      error:
        `glab did not finish for ${host} (timed out or produced no usable output). ` +
        'Try again; for very large projects use the Open filter.',
    };
  }
  return { success: false, error: `${error.message}: ${stderr || `exit ${error.exitCode}`}` };
}

export function sourceHostErrorResponse(
  error: unknown,
  context?: SourceHostErrorContext,
): IPCResponse<never> {
  if (error instanceof GlabApiError) return glabErrorResponse(error, context);
  if (!(error instanceof GhApiError)) return errorResponse(error);

  const stderr = error.stderr.trim();
  const workflowScopeRecovery = getWorkflowScopeRecoveryMessage(stderr, error.hostname);
  if (workflowScopeRecovery) {
    return { success: false, error: workflowScopeRecovery };
  }
  if (/Not Found|HTTP 404/i.test(stderr)) {
    return {
      success: false,
      error:
        'Repository not found, or the active GitHub CLI account cannot access it. ' +
        'Check `gh auth status` and switch accounts with `gh auth switch` if needed.',
    };
  }
  return {
    success: false,
    error: `${error.message}: ${stderr || `exit ${error.exitCode}`}`,
  };
}

/** Kept for existing imports; use `sourceHostErrorResponse`. */
export const ghErrorResponse = sourceHostErrorResponse;
