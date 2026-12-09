import type { ProviderId } from '../../../shared/sourceHost';

/** A source-host backend (GitHub, GitLab). Members are added in a later task. */
export interface SourceHostProvider {
  readonly id: ProviderId;
}
