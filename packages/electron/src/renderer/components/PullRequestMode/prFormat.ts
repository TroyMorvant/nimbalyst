/**
 * Shared formatting helpers for the PR review panel.
 */

import type { EditorContextItem } from '@nimbalyst/runtime';
import type { ChangeRequestRow } from '../../services/RendererPullRequestService';
import { buildWebUrl, knownProviderForHost, PROVIDER_UI, type RepoRef } from '../../../shared/sourceHost';

/** Compact relative time ("just now", "5m ago", "3d ago", "2mo ago", "1y ago"). */
export function formatRelative(ms: number): string {
  if (!ms) return '';
  const diff = Date.now() - ms;
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mon = Math.floor(day / 30);
  if (mon < 12) return `${mon}mo ago`;
  return `${Math.floor(mon / 12)}y ago`;
}

/**
 * Draft used when starting an agent session from a pull request.
 *
 * #1556: this must be a self-contained prompt. It previously invoked
 * `/review-contribution`, a slash command that only exists in this repo's
 * `.claude/commands/`, so shipped builds answered "Unknown command".
 */
export function buildReviewContributionDraft(repo: RepoRef, prNumber: number): string {
  const ui = PROVIDER_UI[repo.provider];
  const url = buildWebUrl(repo, 'change', prNumber);
  // `--repo HOST/OWNER/REPO` is how gh and glab address a repo on a non-default host.
  const repoArg = knownProviderForHost(repo.host) === repo.provider ? repo.path : `${repo.host}/${repo.path}`;
  const view = repo.provider === 'github' ? `${ui.cliName} pr view` : `${ui.cliName} mr view`;
  const diff = repo.provider === 'github' ? `${ui.cliName} pr diff` : `${ui.cliName} mr diff`;
  return [
    `Review ${ui.changeName.toLowerCase()} ${url} (repo ${repo.path}, ${ui.changeShort} #${prNumber}) and report your findings here.`,
    '',
    `This is a read-only review. Do not edit, commit, push, merge, or post anything to ${ui.providerName}.`,
    '',
    `1. Read the ${ui.changeShort}: \`${view} ${prNumber} --repo ${repoArg}\` and \`${diff} ${prNumber} --repo ${repoArg}\`, plus the surrounding code for context.`,
    '2. Look for correctness bugs, regressions, missing tests, and mismatches with the conventions already used in the files it touches.',
    '3. Reply with a one-line recommendation, then the findings most important first, each citing file and line.',
  ].join('\n');
}

/** Synthetic document path used to scope the selected PR to its chat pane. */
export function prContextPath(remote: string, prNumber: number): string {
  return `pr://${remote}/${prNumber}`;
}

function htmlUrlOf(pr: ChangeRequestRow, repo: RepoRef): string {
  const raw = pr.raw as { html_url?: unknown } | null;
  return raw && typeof raw.html_url === 'string'
    ? raw.html_url
    : buildWebUrl(repo, 'change', pr.number);
}

/** Compact, bounded identity card sent with each prompt while a PR is selected. */
export function buildPrContextItem(repo: RepoRef, pr: ChangeRequestRow): EditorContextItem {
  const author = pr.authorLogin ?? 'unknown';
  const labels = pr.labels.length > 0 ? pr.labels.join(', ') : 'none';
  const reviewers = pr.reviewers.length > 0
    ? pr.reviewers.map((reviewer) => `${reviewer.login} (${reviewer.state})`).join(', ')
    : 'none';

  return {
    id: `pr-${pr.number}`,
    icon: 'merge',
    label: `PR #${pr.number}`,
    description: [
      `Pull request: #${pr.number} ${pr.title}`,
      `Remote: ${repo.path}`,
      `State: ${pr.state}`,
      `Draft: ${pr.isDraft ? 'yes' : 'no'}`,
      `Author: ${author}`,
      `Branches: ${pr.headRef} -> ${pr.baseRef}`,
      `Head SHA: ${pr.headSha}`,
      `URL: ${htmlUrlOf(pr, repo)}`,
      `Changes: +${pr.additions} -${pr.deletions} across ${pr.changedFiles} files`,
      `CI: ${pr.ciStatus ?? 'unknown'}`,
      `Mergeable: ${pr.mergeable ?? 'unknown'}`,
      `Labels: ${labels}`,
      `Reviewers: ${reviewers}`,
      `Comments: ${pr.commentsCount} conversation, ${pr.reviewCommentsCount} review`,
    ].join('\n'),
  };
}
