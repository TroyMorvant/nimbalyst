import type { JSX } from 'react';
import { useState } from 'react';

export const GH_WORKFLOW_SCOPE_REFRESH_COMMAND = 'gh auth refresh -h github.com -s workflow';

/** The `gh auth refresh -h <host> -s workflow` command the main process put in `error`, for any host. */
function findWorkflowScopeRefreshCommand(error: string): string | null {
  return error.match(/gh auth refresh -h [^\s]+ -s workflow/)?.[0] ?? null;
}

interface PullRequestActionErrorProps {
  error: string;
}

export function PullRequestActionError({ error }: PullRequestActionErrorProps): JSX.Element {
  const [copied, setCopied] = useState(false);
  const recoveryCommand = findWorkflowScopeRefreshCommand(error);

  const copyRecoveryCommand = () => {
    if (!recoveryCommand) return;
    navigator.clipboard.writeText(recoveryCommand).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };

  return (
    <span
      className="pr-action-error text-nim-error text-[11px] max-w-[480px] whitespace-normal"
      role="alert"
      title={error}
    >
      {error}
      {recoveryCommand && (
        <button
          type="button"
          className="ml-2 text-nim-link hover:text-nim-link-hover hover:underline text-[11px]"
          onClick={copyRecoveryCommand}
          data-testid="pr-copy-workflow-scope-command"
        >
          {copied ? 'Copied' : 'Copy command'}
        </button>
      )}
    </span>
  );
}
