import type { ProviderId, RepoRef } from '../../../shared/sourceHost';

const PROVIDER_IDS: readonly ProviderId[] = ['github', 'gitlab'];

/** Letters, digits, `.` and `-`, optional `:port`. A leading `-` could be read as a CLI flag. */
const HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]*(?::[0-9]{1,5})?$/;

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && (PROVIDER_IDS as readonly string[]).includes(value);
}

export function isValidSourceHost(value: unknown): value is string {
  return typeof value === 'string' && HOST_PATTERN.test(value);
}

/**
 * Validates a `RepoRef` that crossed the IPC boundary. Every handler that
 * takes a repo calls this before handing it to a provider, because the host
 * and path end up in CLI arguments and API paths.
 */
export function assertRepoRef(value: unknown): asserts value is RepoRef {
  const ref = value as Partial<RepoRef> | null;
  const valid =
    typeof ref === 'object' &&
    ref !== null &&
    isProviderId(ref.provider) &&
    isValidSourceHost(ref.host) &&
    typeof ref.path === 'string' &&
    ref.path.split('/').length >= 2 &&
    ref.path.split('/').every((segment) => segment.length > 0);
  if (!valid) {
    throw new Error(`Invalid source-host repo: ${JSON.stringify(value)}`);
  }
}
