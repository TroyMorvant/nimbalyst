import { BrowserWindow } from "electron";
import log from "electron-log/main";
import type { GithubIssueListOptions } from "../services/GhApiService.issues";
import type {
  HostedIssueCommentRow,
  HostedIssueEventRow,
  HostedIssueListFilters,
  HostedIssueRow,
} from "../services/GithubIssuesStore";
import {
  getGithubIssuesStore,
  getGithubPollScheduler,
  getProviderRegistry,
} from "../services/GithubServices";
import { assertRepoRef } from "../services/sourceHost/assertRepoRef";
import type { SourceHostProvider } from "../services/sourceHost/SourceHostProvider";
import { cacheRemoteKey } from "../services/sourceHost/cacheKeys";
import type { RepoRef } from "../../shared/sourceHost";
import {
  getGithubIssueAdoptionService,
  type GithubIssueAdoptionResult,
} from "../services/GithubIssueAdoptionService";
import {
  getGithubIssueOverlayService,
  type GithubIssueOverlayInput,
  type GithubIssueOverlayResult,
} from "../services/GithubIssueOverlayService";
import {
  assertGithubIssueNumber,
  assertGithubIssueState,
  assertGithubWritableIssueState,
  assertWorkspacePath,
} from "../services/ghApiHelpers";
import { safeHandle } from "../utils/ipcRegistry";
import { sourceHostErrorResponse, type IPCResponse } from "./githubIpcErrors";

const logger = log.scope("GithubIssueHandlers");

function emitIssueListUpdated(workspacePath: string, remote: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("issue:list-updated", { workspacePath, remote });
    }
  }
}

function validateRoute(
  workspacePath: string,
  repo: unknown,
  number?: number
): asserts repo is RepoRef {
  assertWorkspacePath(workspacePath);
  assertRepoRef(repo);
  if (number !== undefined) assertGithubIssueNumber(number);
}

function providerFor(repo: RepoRef): SourceHostProvider {
  return getProviderRegistry().getProvider(repo.provider);
}

export function registerGithubIssueHandlers(): void {
  safeHandle(
    "issue:list",
    async (
      _event,
      workspacePath: string,
      repo: RepoRef,
      filters: HostedIssueListFilters = {}
    ): Promise<IPCResponse<HostedIssueRow[]>> => {
      try {
        validateRoute(workspacePath, repo);
        if (filters.state) assertGithubIssueState(filters.state);
        const stored = await getGithubIssuesStore().list(
          workspacePath,
          cacheRemoteKey(repo),
          filters
        );
        // The store column holds the provider-qualified key; callers see the repo path.
        const rows = stored.map((row) => ({ ...row, remote: repo.path }));
        return { success: true, data: rows };
      } catch (error) {
        logger.error("issue:list failed", { workspacePath, repo, error });
        return sourceHostErrorResponse(error);
      }
    }
  );

  safeHandle(
    "issue:get",
    async (
      _event,
      workspacePath: string,
      repo: RepoRef,
      number: number
    ): Promise<IPCResponse<HostedIssueRow>> => {
      try {
        validateRoute(workspacePath, repo, number);
        const row = await providerFor(repo).getIssue(
          workspacePath,
          repo,
          number
        );
        return { success: true, data: row };
      } catch (error) {
        logger.error("issue:get failed", {
          workspacePath,
          repo,
          number,
          error,
        });
        return sourceHostErrorResponse(error);
      }
    }
  );

  safeHandle(
    "issue:comments",
    async (
      _event,
      workspacePath: string,
      repo: RepoRef,
      number: number
    ): Promise<IPCResponse<HostedIssueCommentRow[]>> => {
      try {
        validateRoute(workspacePath, repo, number);
        const rows = await providerFor(repo).getIssueComments(
          workspacePath,
          repo,
          number
        );
        return { success: true, data: rows };
      } catch (error) {
        logger.error("issue:comments failed", {
          workspacePath,
          repo,
          number,
          error,
        });
        return sourceHostErrorResponse(error);
      }
    }
  );

  safeHandle(
    "issue:timeline",
    async (
      _event,
      workspacePath: string,
      repo: RepoRef,
      number: number
    ): Promise<IPCResponse<HostedIssueEventRow[]>> => {
      try {
        validateRoute(workspacePath, repo, number);
        const rows = await providerFor(repo).getIssueTimeline(
          workspacePath,
          repo,
          number
        );
        return { success: true, data: rows };
      } catch (error) {
        logger.error("issue:timeline failed", {
          workspacePath,
          repo,
          number,
          error,
        });
        return sourceHostErrorResponse(error);
      }
    }
  );

  safeHandle(
    "issue:comment",
    async (
      _event,
      workspacePath: string,
      repo: RepoRef,
      number: number,
      body: string
    ): Promise<IPCResponse<HostedIssueCommentRow>> => {
      try {
        validateRoute(workspacePath, repo, number);
        const row = await providerFor(repo).commentOnIssue(
          workspacePath,
          repo,
          number,
          body
        );
        emitIssueListUpdated(workspacePath, repo.path);
        return { success: true, data: row };
      } catch (error) {
        logger.error("issue:comment failed", {
          workspacePath,
          repo,
          number,
          error,
        });
        return sourceHostErrorResponse(error, {
          action: "mutation",
          path: repo?.path ?? "",
        });
      }
    }
  );

  safeHandle(
    "issue:set-state",
    async (
      _event,
      workspacePath: string,
      repo: RepoRef,
      number: number,
      state: unknown
    ): Promise<IPCResponse<HostedIssueRow>> => {
      try {
        validateRoute(workspacePath, repo, number);
        assertGithubWritableIssueState(state);
        const row = await providerFor(repo).setIssueState(
          workspacePath,
          repo,
          number,
          state
        );
        emitIssueListUpdated(workspacePath, repo.path);
        return { success: true, data: row };
      } catch (error) {
        logger.error("issue:set-state failed", {
          workspacePath,
          repo,
          number,
          state,
          error,
        });
        return sourceHostErrorResponse(error, {
          action: "mutation",
          path: repo?.path ?? "",
        });
      }
    }
  );

  safeHandle(
    "issue:refresh",
    async (
      _event,
      workspacePath: string,
      repo: RepoRef,
      options: GithubIssueListOptions = { state: "all" }
    ): Promise<IPCResponse<HostedIssueRow[]>> => {
      try {
        validateRoute(workspacePath, repo);
        const rows = await providerFor(repo).listIssues(
          workspacePath,
          repo,
          options
        );
        emitIssueListUpdated(workspacePath, repo.path);
        return { success: true, data: rows };
      } catch (error) {
        logger.error("issue:refresh failed", { workspacePath, repo, error });
        return sourceHostErrorResponse(error);
      }
    }
  );

  safeHandle(
    "issue:poll-now",
    async (
      _event,
      workspacePath: string
    ): Promise<IPCResponse<{ ok: boolean }>> => {
      try {
        assertWorkspacePath(workspacePath);
        await getGithubPollScheduler().pollNow(workspacePath);
        return { success: true, data: { ok: true } };
      } catch (error) {
        logger.error("issue:poll-now failed", { workspacePath, error });
        return sourceHostErrorResponse(error);
      }
    }
  );

  safeHandle(
    "issue:overlay-get-or-create",
    async (
      _event,
      workspacePath: string,
      input: Omit<GithubIssueOverlayInput, "workspacePath">
    ): Promise<IPCResponse<GithubIssueOverlayResult>> => {
      try {
        assertWorkspacePath(workspacePath);
        if (!input || typeof input !== "object") {
          throw new Error("issue:overlay-get-or-create input required");
        }
        const result = await getGithubIssueOverlayService().getOrCreate({
          ...input,
          workspacePath,
        });
        return { success: true, data: result };
      } catch (error) {
        logger.error("issue:overlay-get-or-create failed", { workspacePath, error });
        return sourceHostErrorResponse(error);
      }
    }
  );

  safeHandle(
    "issue:adopt",
    async (
      _event,
      workspacePath: string,
      repo: RepoRef,
      number: number,
      options: { primaryType?: unknown } = {}
    ): Promise<IPCResponse<GithubIssueAdoptionResult>> => {
      try {
        validateRoute(workspacePath, repo, number);
        const primaryType = options.primaryType;
        if (
          primaryType !== undefined &&
          (typeof primaryType !== "string" || primaryType.trim().length === 0)
        ) {
          throw new Error("issue:adopt primaryType must be a non-empty string");
        }
        const result = await getGithubIssueAdoptionService().adopt({
          workspacePath,
          repo,
          number,
          primaryType:
            typeof primaryType === "string" ? primaryType.trim() : undefined,
        });
        emitIssueListUpdated(workspacePath, repo.path);
        return { success: true, data: result };
      } catch (error) {
        logger.error("issue:adopt failed", {
          workspacePath,
          repo,
          number,
          error,
        });
        return sourceHostErrorResponse(error);
      }
    }
  );
}
