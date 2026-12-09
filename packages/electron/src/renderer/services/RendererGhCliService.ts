/**
 * RendererGhCliService - Renderer-side facade for the `gh` CLI detector.
 *
 * Thin wrapper over the preload bridge methods. Used by the PR review panel's
 * onboarding banner to surface GitHub CLI install/auth state without exposing
 * any credentials.
 */

import type { GhCliStatus as MainGhCliStatus } from '../../main/services/GhCliDetector';
import type { ProviderId } from '../../shared/sourceHost';

// Re-export the type as a module-scoped alias so consumers can
// `import type { GhCliStatus } from '.../RendererGhCliService'`.
export type GhCliStatus = MainGhCliStatus;

export class RendererGhCliService {
  async getStatus(): Promise<GhCliStatus> {
    if (!window.electronAPI) {
      throw new Error('electronAPI not available');
    }

    const response = await window.electronAPI.ghCliStatus();
    if (!response.success || !response.data) {
      throw new Error(response.error || 'Failed to get gh CLI status');
    }
    return response.data;
  }

  /** CLI install/auth status for a provider on a host (`pr:cli-status`). */
  async getStatusFor(provider: ProviderId, host: string): Promise<GhCliStatus> {
    if (!window.electronAPI) {
      throw new Error('electronAPI not available');
    }

    const response = await window.electronAPI.prCliStatus(provider, host);
    if (!response.success || !response.data) {
      throw new Error(response.error || 'Failed to get CLI status');
    }
    return response.data;
  }

  /** Clear the provider's main-process status cache for a host and re-probe (`pr:cli-refresh-status`). */
  async refreshStatusFor(provider: ProviderId, host: string): Promise<GhCliStatus> {
    if (!window.electronAPI) {
      throw new Error('electronAPI not available');
    }

    const response = await window.electronAPI.prCliRefreshStatus(provider, host);
    if (!response.success || !response.data) {
      throw new Error(response.error || 'Failed to refresh CLI status');
    }
    return response.data;
  }

  async refreshStatus(): Promise<GhCliStatus> {
    if (!window.electronAPI) {
      throw new Error('electronAPI not available');
    }

    const response = await window.electronAPI.ghCliRefreshStatus();
    if (!response.success || !response.data) {
      throw new Error(response.error || 'Failed to refresh gh CLI status');
    }
    return response.data;
  }

  onStatusChanged(callback: (status: GhCliStatus) => void): () => void {
    if (!window.electronAPI) {
      throw new Error('electronAPI not available');
    }
    return window.electronAPI.onGhCliStatusChanged(callback);
  }
}

let instance: RendererGhCliService | null = null;

export function getGhCliService(): RendererGhCliService {
  if (!instance) {
    instance = new RendererGhCliService();
  }
  return instance;
}
