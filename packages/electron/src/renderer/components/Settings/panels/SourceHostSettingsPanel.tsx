/**
 * SourceHostSettingsPanel — project settings for the source host (GitHub or
 * GitLab) plus the `gh` CLI account the PR review feature uses (issue #307).
 *
 * - Project scope: choose the provider override (Automatic, GitHub, GitLab,
 *   None) and an optional API host.
 * - The `gh` account section renders unless the project is known not to be
 *   GitHub (override of GitLab or None, or a remote that resolves to GitLab).
 * - The title and visibility use the panel's own workspace, which need not be
 *   the active one.
 * - Account selection follows the global-default + per-project-override pattern.
 *
 * - User scope: pick the GLOBAL default account.
 * - Project scope: pick an OVERRIDE for this project (or fall back to default).
 *
 * Nimbalyst stores only the chosen login; the token is resolved from gh's
 * keyring per request and never persisted.
 */

import type { JSX } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import type { SettingsScope } from '../SettingsView';
import {
  getPullRequestService,
  type SourceHostOverrideValue,
} from '../../../services/RendererPullRequestService';
import { PROVIDER_UI, type SourceHostResolution } from '../../../../shared/sourceHost';
import { shouldShowGhAccountSection, sourceHostAtom } from '../../../store/atoms/pullRequests';
import { refreshSourceHost } from '../../../store/listeners/pullRequestListeners';

/**
 * The source host of `workspacePath`, resolved without probing any CLI. Uses
 * `sourceHostAtom` when it holds this workspace (it carries probe results the
 * panel published); otherwise asks main directly. Never writes the atom, so a
 * non-active workspace cannot overwrite the active one's state. Bump
 * `reloadKey` to re-detect after the override changes.
 */
export function useWorkspaceSourceHost(
  workspacePath: string | undefined,
  reloadKey = 0,
): SourceHostResolution | null {
  const info = useAtomValue(sourceHostAtom);
  const [detected, setDetected] = useState<{ workspacePath: string; resolution: SourceHostResolution } | null>(null);

  useEffect(() => {
    if (!workspacePath) return;
    let cancelled = false;
    getPullRequestService()
      .detectRemote(workspacePath)
      .then((resolution) => {
        if (!cancelled) setDetected({ workspacePath, resolution });
      })
      .catch(() => {
        // Labels fall back to GitHub and the account section stays visible.
      });
    return () => {
      cancelled = true;
    };
  }, [workspacePath, reloadKey]);

  if (!workspacePath) return null;
  if (info?.workspacePath === workspacePath) return info.resolution;
  return detected?.workspacePath === workspacePath ? detected.resolution : null;
}

/** Labels for a resolution; anything not resolved keeps today's GitHub labels. */
function providerNameFor(resolution: SourceHostResolution | null): string {
  return PROVIDER_UI[resolution?.status === 'resolved' ? resolution.repo.provider : 'github'].providerName;
}

interface SourceHostSettingsPanelProps {
  scope: SettingsScope;
  workspacePath?: string;
}

interface GhAccount {
  login: string;
  host: string;
  active: boolean;
}

function GhAccountSection({ scope, workspacePath }: SourceHostSettingsPanelProps): JSX.Element {
  const [accounts, setAccounts] = useState<GhAccount[]>([]);
  const [defaultAccount, setDefaultAccount] = useState<string | null>(null);
  const [override, setOverride] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const service = getPullRequestService();
  const isProject = scope === 'project' && !!workspacePath;

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [accs, config] = await Promise.all([
        service.listAccounts(),
        service.getAccountConfig(workspacePath),
      ]);
      setAccounts(accs);
      setDefaultAccount(config.defaultAccount);
      setOverride(config.override);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load GitHub accounts');
    } finally {
      setLoading(false);
    }
  }, [service, workspacePath]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleDefaultChange = useCallback(
    async (login: string | null) => {
      setDefaultAccount(login);
      await service.setDefaultAccount(login);
    },
    [service],
  );

  const handleOverrideChange = useCallback(
    async (login: string | null) => {
      if (!workspacePath) return;
      setOverride(login);
      await service.setAccountOverride(workspacePath, login);
    },
    [service, workspacePath],
  );

  const noAccounts = !loading && accounts.length === 0;

  return (
    <div className="source-host-gh-account flex flex-col" data-testid="github-account-panel">
      <div className="mb-3">
        <h4 className="text-[15px] font-semibold leading-tight mb-1.5 text-[var(--nim-text)]">
          GitHub Account
        </h4>
        <p className="text-[13px] leading-relaxed text-[var(--nim-text-muted)]">
          {isProject
            ? 'Choose which GitHub CLI account PR review uses for this project. Useful when a project belongs to a different account than your default (e.g. work vs personal).'
            : 'Choose the default GitHub CLI account PR review uses. Each project can override this from its Project settings.'}
        </p>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 py-6 text-[var(--nim-text-muted)] text-sm">
          <div className="spinner w-4 h-4 border-[2px] border-[var(--nim-bg-secondary)] border-t-[var(--nim-primary)] rounded-full animate-spin" />
          Loading accounts…
        </div>
      ) : error ? (
        <div className="flex flex-col items-start gap-2 py-4 text-[var(--nim-error)] text-sm">
          <span>{error}</span>
          <button className="text-xs text-[var(--nim-primary)] hover:underline" onClick={() => void reload()}>
            Retry
          </button>
        </div>
      ) : noAccounts ? (
        <div className="flex items-start gap-2.5 p-3 bg-[rgba(96,165,250,0.08)] border border-[rgba(96,165,250,0.2)] rounded-lg text-[13px] text-[var(--nim-text-muted)]">
          <MaterialSymbol icon="info" size={16} className="text-[var(--nim-primary)] shrink-0 mt-0.5" />
          <div>
            No GitHub CLI accounts found. Run <code className="text-[11px] bg-[var(--nim-code-bg)] px-1 py-[1px] rounded">gh auth login</code> in your terminal, then reload.
          </div>
        </div>
      ) : (
        <div className="provider-panel-section py-2">
          <label className="block text-[13px] font-medium text-[var(--nim-text)] mb-2">
            {isProject ? 'Account for this project' : 'Default account'}
          </label>
          <select
            data-testid="github-account-select"
            className="w-full max-w-sm px-2.5 py-2 text-[13px] bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-md text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)] transition-colors"
            value={isProject ? override ?? '' : defaultAccount ?? ''}
            onChange={(e) => {
              const value = e.target.value || null;
              if (isProject) void handleOverrideChange(value);
              else void handleDefaultChange(value);
            }}
          >
            <option value="">
              {isProject
                ? `Use default${defaultAccount ? ` (${defaultAccount})` : ''}`
                : 'Active gh account (no preference)'}
            </option>
            {accounts.map((acc) => (
              <option key={`${acc.host}:${acc.login}`} value={acc.login}>
                {acc.login}
                {acc.host !== 'github.com' ? ` — ${acc.host}` : ''}
                {acc.active ? ' (active)' : ''}
              </option>
            ))}
          </select>

          {isProject && (
            <p className="text-[11px] text-[var(--nim-text-faint)] mt-2">
              Effective account:{' '}
              <strong className="text-[var(--nim-text-muted)]">
                {override ?? defaultAccount ?? 'active gh account'}
              </strong>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

type ProviderChoice = 'automatic' | 'github' | 'gitlab' | 'none';

function toChoice(value: SourceHostOverrideValue | null): ProviderChoice {
  return value ? value.provider : 'automatic';
}

export function SourceHostSettingsPanel({ scope, workspacePath }: SourceHostSettingsPanelProps): JSX.Element {
  const service = getPullRequestService();
  const isProject = scope === 'project' && !!workspacePath;
  const [resolutionKey, setResolutionKey] = useState(0);
  const resolution = useWorkspaceSourceHost(isProject ? workspacePath : undefined, resolutionKey);
  const providerName = providerNameFor(resolution);

  const [loaded, setLoaded] = useState<SourceHostOverrideValue | null>(null);
  // The user-scope default account only applies to GitHub, so it always shows.
  const showGhAccount = !isProject || shouldShowGhAccountSection(loaded, resolution);
  const [choice, setChoice] = useState<ProviderChoice>('automatic');
  const [apiHost, setApiHost] = useState('');
  const [loading, setLoading] = useState(isProject);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isProject || !workspacePath) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    service
      .getSourceHostOverride(workspacePath)
      .then((value) => {
        if (cancelled) return;
        setLoaded(value);
        setChoice(toChoice(value));
        setApiHost(value?.apiHost ?? '');
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load the provider setting');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [service, isProject, workspacePath]);

  const showApiHost = choice === 'github' || choice === 'gitlab';
  const trimmedHost = apiHost.trim();
  const nextValue: SourceHostOverrideValue | null =
    choice === 'automatic'
      ? null
      : choice === 'none'
        ? { provider: 'none' }
        : { provider: choice, ...(trimmedHost ? { apiHost: trimmedHost } : {}) };
  const dirty = JSON.stringify(nextValue) !== JSON.stringify(loaded);

  const handleSave = useCallback(async () => {
    if (!workspacePath) return;
    setSaving(true);
    setError(null);
    try {
      await service.setSourceHostOverride(workspacePath, nextValue);
      setLoaded(nextValue);
      setResolutionKey((key) => key + 1);
      await refreshSourceHost(workspacePath);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save the provider setting');
    } finally {
      setSaving(false);
    }
  }, [service, workspacePath, nextValue]);

  return (
    <div className="source-host-settings-panel provider-panel flex flex-col" data-testid="source-host-settings-panel">
      <div className="provider-panel-header mb-5 pb-4 border-b border-[var(--nim-border)]">
        <h3 className="provider-panel-title text-xl font-semibold leading-tight mb-1.5 text-[var(--nim-text)]">
          {providerName}
        </h3>
        <p className="provider-panel-description text-[13px] leading-relaxed text-[var(--nim-text-muted)]">
          {isProject
            ? 'Choose which source host this project uses for pull and merge requests, and which account is used.'
            : 'Choose the default GitHub CLI account PR review uses. Each project can override this from its Project settings.'}
        </p>
      </div>

      {isProject && (
        <div className="provider-panel-section py-2 mb-4">
          <label className="block text-[13px] font-medium text-[var(--nim-text)] mb-2" htmlFor="source-host-provider-select">
            Provider
          </label>
          <select
            id="source-host-provider-select"
            data-testid="source-host-provider-select"
            className="w-full max-w-sm px-2.5 py-2 text-[13px] bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-md text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)] transition-colors"
            value={choice}
            disabled={loading || saving}
            onChange={(e) => setChoice(e.target.value as ProviderChoice)}
          >
            <option value="automatic">Automatic</option>
            <option value="github">GitHub</option>
            <option value="gitlab">GitLab</option>
            <option value="none">None</option>
          </select>

          {showApiHost && (
            <div className="mt-3">
              <label className="block text-[13px] font-medium text-[var(--nim-text)] mb-2" htmlFor="source-host-api-host-input">
                API host
              </label>
              <input
                id="source-host-api-host-input"
                data-testid="source-host-api-host-input"
                type="text"
                className="w-full max-w-sm px-2.5 py-2 text-[13px] bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-md text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)] transition-colors"
                placeholder={choice === 'gitlab' ? 'gitlab.example.com' : 'github.example.com'}
                value={apiHost}
                disabled={saving}
                onChange={(e) => setApiHost(e.target.value)}
              />
              <p className="text-[11px] text-[var(--nim-text-faint)] mt-1.5">
                Leave empty to use the host of the git remote.
              </p>
            </div>
          )}

          <div className="mt-3 flex items-center gap-3">
            <button
              type="button"
              data-testid="source-host-save"
              className="px-3 py-1.5 text-[13px] rounded-md bg-[var(--nim-primary)] text-white disabled:opacity-50 cursor-pointer disabled:cursor-default"
              disabled={loading || saving || !dirty}
              onClick={() => void handleSave()}
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
            {error && <span className="text-[13px] text-[var(--nim-error)]">{error}</span>}
          </div>
        </div>
      )}

      {showGhAccount && <GhAccountSection scope={scope} workspacePath={workspacePath} />}
    </div>
  );
}
