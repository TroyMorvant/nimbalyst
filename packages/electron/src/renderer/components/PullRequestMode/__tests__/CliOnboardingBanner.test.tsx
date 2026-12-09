// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider as JotaiProvider } from 'jotai';
import { store } from '@nimbalyst/runtime/store';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';
import { ghCliStatusAtom, sourceHostAtom } from '../../../store/atoms/pullRequests';
import { CliOnboardingBanner } from '../CliOnboardingBanner';

const mocks = vi.hoisted(() => ({ getStatus: vi.fn(), getStatusFor: vi.fn(), refreshStatus: vi.fn() }));

vi.mock('../../../services/RendererGhCliService', () => ({
  getGhCliService: () => mocks,
}));
vi.mock('../../../store/listeners/pullRequestListeners', () => ({
  loadCliStatus: vi.fn(),
  probeSourceHost: vi.fn(),
}));

describe('CliOnboardingBanner', () => {
  beforeEach(() => {
    store.set(activeWorkspacePathAtom, '/ws');
    store.set(ghCliStatusAtom, null);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows the login command of the resolved host from the shared status without asking any CLI', () => {
    store.set(sourceHostAtom, {
      workspacePath: '/ws',
      resolution: { status: 'resolved', repo: { provider: 'gitlab', host: 'gitlab.corp', path: 'g/p' } },
    });
    store.set(ghCliStatusAtom, { installed: true, authed: false });

    render(<JotaiProvider store={store}><CliOnboardingBanner /></JotaiProvider>);

    expect(screen.getByText('glab auth login --hostname gitlab.corp')).toBeDefined();
    expect(screen.queryByText(/gh auth login/)).toBeNull();
    expect(mocks.getStatus).not.toHaveBeenCalled();
    expect(mocks.getStatusFor).not.toHaveBeenCalled();
  });

  it('renders nothing until the status for the resolved repo is known', () => {
    store.set(sourceHostAtom, {
      workspacePath: '/ws',
      resolution: { status: 'resolved', repo: { provider: 'github', host: 'ghe.corp', path: 'o/r' } },
    });

    const { container } = render(<JotaiProvider store={store}><CliOnboardingBanner /></JotaiProvider>);

    expect(container.querySelector('.gh-onboarding-banner')).toBeNull();
  });

  it('lists both login commands for an unresolved host', () => {
    store.set(sourceHostAtom, {
      workspacePath: '/ws',
      resolution: { status: 'unresolved', host: 'git.corp', path: 'team/app' },
    });

    render(<JotaiProvider store={store}><CliOnboardingBanner /></JotaiProvider>);

    expect(screen.getByText('gh auth login --hostname git.corp')).toBeDefined();
    expect(screen.getByText('glab auth login --hostname git.corp')).toBeDefined();
  });
});
