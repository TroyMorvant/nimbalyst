/**
 * CliOnboardingBanner — surfaces the provider CLI (`gh` / `glab`) install and
 * auth state inside the source-host panel.
 *
 * Rendered as a sticky top bar by the panel shell. It reads the status the
 * panel already loaded into `ghCliStatusAtom` for the active workspace's repo
 * and never spawns a CLI itself, so it cannot show another host's status.
 * When the workspace's host could not be resolved it lists both login commands
 * and links to the project settings override. Dismissal persistence is handled
 * by the parent via the `onDismiss` callback.
 */

import type { JSX } from 'react';
import { useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { PROVIDER_UI, type ProviderId } from '../../../shared/sourceHost';
import { activeWorkspacePathAtom } from '../../store/atoms/openProjects';
import { ghCliStatusAtom, sourceHostAtom } from '../../store/atoms/pullRequests';
import { openSettingsCommandAtom } from '../../store/atoms/settingsNavigation';
import { getGhCliService } from '../../services/RendererGhCliService';
import { loadCliStatus, probeSourceHost } from '../../store/listeners/pullRequestListeners';

interface CliOnboardingBannerProps {
  /** Called when the user dismisses the banner. */
  onDismiss?: () => void;
  /** When false, the banner stays hidden regardless of status. */
  visible?: boolean;
}

const CLI_INSTALL_URL: Record<ProviderId, string> = {
  github: 'https://cli.github.com/',
  gitlab: 'https://gitlab.com/gitlab-org/cli#installation',
};

export function CliOnboardingBanner({
  onDismiss,
  visible = true,
}: CliOnboardingBannerProps): JSX.Element | null {
  const workspacePath = useAtomValue(activeWorkspacePathAtom);
  const sourceHost = useAtomValue(sourceHostAtom);
  const status = useAtomValue(ghCliStatusAtom);
  const openSettings = useSetAtom(openSettingsCommandAtom);
  const [isRechecking, setIsRechecking] = useState(false);

  const resolution = workspacePath && sourceHost?.workspacePath === workspacePath
    ? sourceHost.resolution
    : null;

  if (!visible || !workspacePath || !resolution) return null;

  const copyCommand = (command: string) => {
    navigator.clipboard.writeText(command).catch(() => {
      // Clipboard permission denied — silent; user can still type the command.
    });
  };

  const openSourceHostSettings = () => {
    openSettings({
      category: 'project-github',
      scope: 'project',
      timestamp: Date.now(),
      destination: {
        scope: 'project',
        category: 'project-github',
        target: { kind: 'workspace', workspacePath },
      },
    });
  };

  const renderLoginCommand = (command: string) => (
    <>
      <code className="font-mono bg-nim px-1.5 py-0.5 rounded text-nim">{command}</code>
      <button
        type="button"
        className="text-nim-link hover:text-nim-link-hover hover:underline text-xs"
        onClick={() => copyCommand(command)}
        title="Copy command"
      >
        Copy
      </button>
    </>
  );

  let heading: string;
  let body: JSX.Element;
  let installProvider: ProviderId | null = null;
  let recheck: () => Promise<void>;

  if (resolution.status === 'unresolved') {
    const { host } = resolution;
    heading = `Sign in to the CLI for ${host}`;
    body = (
      <div className="text-nim-muted text-xs mt-1 flex items-center gap-2 flex-wrap">
        Nimbalyst could not tell which provider {host} is. Run
        {renderLoginCommand(PROVIDER_UI.github.loginCommand(host))}
        for GitHub or
        {renderLoginCommand(PROVIDER_UI.gitlab.loginCommand(host))}
        for GitLab in your terminal, or choose the provider in
        <button
          type="button"
          className="text-nim-link hover:text-nim-link-hover hover:underline text-xs"
          onClick={openSourceHostSettings}
        >
          project settings
        </button>
        .
      </div>
    );
    recheck = () => probeSourceHost(workspacePath, { refresh: true });
  } else if (resolution.status === 'resolved') {
    if (!status || (status.installed && status.authed)) return null;
    const { repo } = resolution;
    const ui = PROVIDER_UI[repo.provider];
    if (!status.installed) {
      heading = `${ui.providerName} CLI is required`;
      body = (
        <div className="text-nim-muted text-xs mt-1">
          Working with {ui.providerName} uses your <code className="font-mono">{ui.cliName}</code> CLI
          for all access. Nimbalyst stores no tokens.
        </div>
      );
      installProvider = repo.provider;
    } else {
      heading = `Sign in to ${ui.providerName}`;
      body = (
        <div className="text-nim-muted text-xs mt-1 flex items-center gap-2 flex-wrap">
          Run
          {renderLoginCommand(ui.loginCommand(repo.host))}
          in your terminal. Nimbalyst will pick up your session automatically.
        </div>
      );
    }
    recheck = async () => {
      // The CLI detectors keep a short-lived status cache in the main process; clear the right one first.
      if (repo.provider === 'github') await getGhCliService().refreshStatus();
      else await getGhCliService().refreshStatusFor(repo.provider, repo.host);
      await loadCliStatus(workspacePath, repo);
    };
  } else {
    return null;
  }

  const handleRecheck = async () => {
    setIsRechecking(true);
    try {
      await recheck();
    } catch {
      // Status broadcast will still arrive if the underlying state changes.
    } finally {
      setIsRechecking(false);
    }
  };

  return (
    <div
      className="gh-onboarding-banner flex items-start gap-3 px-4 py-3 border-b border-[var(--nim-border)] bg-nim-tertiary"
      role="status"
    >
      <MaterialSymbol icon="info" size={20} className="text-nim-info shrink-0 mt-0.5" />

      <div className="flex-1 min-w-0">
        <div className="font-medium text-nim text-sm">{heading}</div>
        {body}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {installProvider && (
          <button
            type="button"
            className="nim-button text-xs px-3 py-1.5"
            onClick={() => window.electronAPI?.openExternal(CLI_INSTALL_URL[installProvider])}
          >
            Install {PROVIDER_UI[installProvider].cliName}
          </button>
        )}
        <button
          type="button"
          className="nim-button-secondary text-xs px-3 py-1.5"
          onClick={handleRecheck}
          disabled={isRechecking}
        >
          {isRechecking ? 'Checking…' : 'Recheck'}
        </button>
        {onDismiss && (
          <button
            type="button"
            className="text-nim-muted hover:text-nim p-1"
            onClick={onDismiss}
            title="Dismiss"
            aria-label="Dismiss"
          >
            <MaterialSymbol icon="close" size={16} />
          </button>
        )}
      </div>
    </div>
  );
}
