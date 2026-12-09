/** Typed renderer facade for the workspace-scoped GitHub issue IPC contract. */

import type { GithubIssueListOptions } from "../../main/services/GhApiService.issues";
import type { GithubIssueAdoptionResult } from "../../main/services/GithubIssueAdoptionService";
import type {
  GithubIssueOverlayInput,
  GithubIssueOverlayResult,
} from "../../main/services/GithubIssueOverlayService";
import type {
  HostedIssueCommentRow as MainHostedIssueCommentRow,
  HostedIssueEventRow as MainHostedIssueEventRow,
  HostedIssueListFilters as MainHostedIssueListFilters,
  HostedIssueRow as MainHostedIssueRow,
} from "../../main/services/GithubIssuesStore";
import type { RepoRef } from "../../shared/sourceHost";

export type HostedIssueRow = MainHostedIssueRow;
export type HostedIssueCommentRow = MainHostedIssueCommentRow;
export type HostedIssueEventRow = MainHostedIssueEventRow;
export type HostedIssueListFilters = MainHostedIssueListFilters;
export type GithubIssueRefreshOptions = GithubIssueListOptions;
export type { GithubIssueAdoptionResult };
export type { GithubIssueOverlayResult };

export interface GithubIssueResnapshotResult {
  id: string;
  urn: string;
  titleUpdated: boolean;
  statusUpdated: boolean;
  bodyChanged: boolean;
}

interface IPCResponse<T> {
  success: boolean;
  error?: string;
  data?: T;
}

function api(): NonNullable<typeof window.electronAPI> {
  if (!window.electronAPI) throw new Error("electronAPI not available");
  return window.electronAPI;
}

function unwrap<T>(response: IPCResponse<T>, channel: string): T {
  if (!response.success || response.data === undefined) {
    throw new Error(response.error || `${channel} failed`);
  }
  return response.data;
}

export class RendererGithubIssueService {
  async list(
    workspacePath: string,
    repo: RepoRef,
    filters?: HostedIssueListFilters
  ): Promise<HostedIssueRow[]> {
    return unwrap(
      await api().invoke("issue:list", workspacePath, repo, filters),
      "issue:list"
    );
  }

  async get(
    workspacePath: string,
    repo: RepoRef,
    number: number
  ): Promise<HostedIssueRow> {
    return unwrap(
      await api().invoke("issue:get", workspacePath, repo, number),
      "issue:get"
    );
  }

  async comments(
    workspacePath: string,
    repo: RepoRef,
    number: number
  ): Promise<HostedIssueCommentRow[]> {
    return unwrap(
      await api().invoke("issue:comments", workspacePath, repo, number),
      "issue:comments"
    );
  }

  async timeline(
    workspacePath: string,
    repo: RepoRef,
    number: number
  ): Promise<HostedIssueEventRow[]> {
    return unwrap(
      await api().invoke("issue:timeline", workspacePath, repo, number),
      "issue:timeline"
    );
  }

  async comment(
    workspacePath: string,
    repo: RepoRef,
    number: number,
    body: string
  ): Promise<HostedIssueCommentRow> {
    return unwrap(
      await api().invoke("issue:comment", workspacePath, repo, number, body),
      "issue:comment"
    );
  }

  async setState(
    workspacePath: string,
    repo: RepoRef,
    number: number,
    state: "open" | "closed"
  ): Promise<HostedIssueRow> {
    return unwrap(
      await api().invoke(
        "issue:set-state",
        workspacePath,
        repo,
        number,
        state
      ),
      "issue:set-state"
    );
  }

  async refresh(
    workspacePath: string,
    repo: RepoRef,
    options: GithubIssueRefreshOptions = { state: "all" }
  ): Promise<HostedIssueRow[]> {
    return unwrap(
      await api().invoke("issue:refresh", workspacePath, repo, options),
      "issue:refresh"
    );
  }

  async pollNow(workspacePath: string): Promise<void> {
    unwrap(
      await api().invoke("issue:poll-now", workspacePath),
      "issue:poll-now"
    );
  }

  async adopt(
    workspacePath: string,
    repo: RepoRef,
    number: number,
    options: { primaryType?: string } = {}
  ): Promise<GithubIssueAdoptionResult> {
    return unwrap(
      await api().invoke("issue:adopt", workspacePath, repo, number, options),
      "issue:adopt"
    );
  }

  async getOrCreateOverlay(
    workspacePath: string,
    input: Omit<GithubIssueOverlayInput, "workspacePath">
  ): Promise<GithubIssueOverlayResult> {
    return unwrap(
      await api().invoke("issue:overlay-get-or-create", workspacePath, input),
      "issue:overlay-get-or-create"
    );
  }

  /** Existing importer reconciliation path; tracker notifications refresh the local record. */
  async resnapshot(
    workspacePath: string,
    urn: string
  ): Promise<GithubIssueResnapshotResult> {
    return api().invoke("tracker:importer:resnapshot", { workspacePath, urn });
  }
}

let instance: RendererGithubIssueService | null = null;

export function getGithubIssueService(): RendererGithubIssueService {
  if (!instance) {
    instance = new RendererGithubIssueService();
  }
  return instance;
}
