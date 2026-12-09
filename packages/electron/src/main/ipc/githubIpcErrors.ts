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

function glabErrorResponse(error: GlabApiError): IPCResponse<never> {
  const stderr = error.stderr.trim();
  const host = error.hostname;
  // spawnGlabApi reports a missing binary as exitCode null with the spawn
  // error message ("spawn glab ENOENT") as stderr.
  if (error.exitCode === null && (!stderr || /ENOENT/.test(stderr))) {
    return {
      success: false,
      error: 'glab is not installed. Install it from https://gitlab.com/gitlab-org/cli#installation.',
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
  return { success: false, error: `${error.message}: ${stderr || `exit ${error.exitCode}`}` };
}

export function sourceHostErrorResponse(error: unknown): IPCResponse<never> {
  if (error instanceof GlabApiError) return glabErrorResponse(error);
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
