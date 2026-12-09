import { spawn } from 'child_process';
import log from 'electron-log/main';
import type { GhCliStatus } from './GhCliDetector';
import { getEnhancedPath } from './GhApiService';
import { glabCommand } from './glabApiHelpers';
import type { HostAuthProbe } from './sourceHost/ProviderRegistry';
import { isValidSourceHost } from './sourceHost/assertRepoRef';

const logger = log.scope('GlabCliDetector');

const CACHE_DURATION_MS = 30_000;
const SPAWN_TIMEOUT_MS = 10_000;

interface SpawnOutcome {
  /** Process could not be started (for example ENOENT). */
  failed: boolean;
  code: number | null;
  output: string;
}

/**
 * Run `glab <args>` with `shell: false` and collect stdout and stderr
 * together (glab writes status lines to either). Never rejects.
 */
function runGlab(args: string[], timeoutMs: number): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    try {
      const child = spawn(glabCommand(), args, {
        timeout: timeoutMs,
        shell: false,
        env: { ...process.env, PATH: getEnhancedPath(), NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout?.on('data', (d) => { output += d.toString(); });
      child.stderr?.on('data', (d) => { output += `\n${d.toString()}`; });
      child.on('close', (code) => resolve({ failed: false, code, output }));
      child.on('error', (error) => {
        logger.warn('Failed to spawn glab:', error.message);
        resolve({ failed: true, code: null, output });
      });
    } catch (error: unknown) {
      logger.warn('glab spawn threw:', error instanceof Error ? error.message : 'unknown');
      resolve({ failed: true, code: null, output: '' });
    }
  });
}

/**
 * Detects the GitLab CLI (`glab`) install and per-host login state. Nimbalyst
 * never reads a GitLab token; `glab` owns all credentials.
 */
export class GlabCliDetector implements HostAuthProbe {
  private cache = new Map<string, { status: GhCliStatus; expiresAt: number }>();
  private inFlight = new Map<string, Promise<GhCliStatus>>();

  async getStatus(host: string): Promise<GhCliStatus> {
    const cached = this.cache.get(host);
    if (cached && Date.now() < cached.expiresAt) return cached.status;
    let pending = this.inFlight.get(host);
    if (!pending) {
      pending = this.probe(host).finally(() => {
        this.inFlight.delete(host);
      });
      this.inFlight.set(host, pending);
    }
    return pending;
  }

  private async probe(host: string): Promise<GhCliStatus> {
    if (!isValidSourceHost(host)) return { installed: false, authed: false };
    const versionRun = await runGlab(['--version'], SPAWN_TIMEOUT_MS);
    if (versionRun.failed || versionRun.code !== 0) {
      const status: GhCliStatus = { installed: false, authed: false };
      this.cache.set(host, { status, expiresAt: Date.now() + CACHE_DURATION_MS });
      return status;
    }
    const version = /glab (\S+)/.exec(versionRun.output)?.[1];
    const auth = await runGlab(['auth', 'status', '--hostname', host], SPAWN_TIMEOUT_MS);
    const authed = !auth.failed && auth.code === 0;
    const user = authed ? parseUser(auth.output, host) : undefined;
    const status: GhCliStatus = { installed: true, version, authed, host, user };
    this.cache.set(host, { status, expiresAt: Date.now() + CACHE_DURATION_MS });
    return status;
  }

  /** Whether `glab` holds a login for `host`. Never throws. */
  async isAuthedForHost(host: string): Promise<boolean> {
    if (!isValidSourceHost(host)) return false;
    const run = await runGlab(['auth', 'status', '--hostname', host], SPAWN_TIMEOUT_MS);
    return !run.failed && run.code === 0;
  }

  /** Clear one host's cached status, or every host's when none is given. */
  clearCache(host?: string): void {
    if (host === undefined) this.cache.clear();
    else this.cache.delete(host);
  }
}

function parseUser(text: string, host: string): string | undefined {
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`Logged in to ${escaped} as (\\S+) \\(`).exec(text)?.[1];
}

export const glabCliDetector = new GlabCliDetector();
