/**
 * Helpers for spawning `glab api`, parsing its output and caching responses.
 * Used by GlabCliDetector and GlabApiService.
 */

import { spawn } from 'child_process';
import { StringDecoder } from 'string_decoder';
import log from 'electron-log/main';
import { getEnhancedPath } from './GhApiService';

const logger = log.scope('glabApiHelpers');

const SPAWN_TIMEOUT_MS = 30_000;

/** TTL for list responses. */
export const LIST_TTL_MS = 60_000;
/** TTL for single-item (detail) responses. */
export const DETAIL_TTL_MS = 30_000;

export interface GlabSpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export function glabCommand(): string {
  return process.env.NIMBALYST_GLAB_PATH || 'glab';
}

function parseStatus(stderr: string, stdout: string): number | null {
  const http = /\(HTTP (\d{3})\)/.exec(stderr);
  if (http) return Number(http[1]);
  try {
    const body = JSON.parse(stdout) as { message?: unknown };
    if (typeof body?.message === 'string') {
      const m = /^(\d{3})\b/.exec(body.message);
      if (m) return Number(m[1]);
    }
  } catch {
    // stdout is not a JSON error body
  }
  return null;
}

export class GlabApiError extends Error {
  stderr: string;
  stdout: string;
  exitCode: number | null;
  hostname: string;
  status: number | null;

  constructor(
    message: string,
    details: { stderr?: string; stdout?: string; exitCode?: number | null; hostname?: string },
  ) {
    super(message);
    this.name = 'GlabApiError';
    this.stderr = details.stderr ?? '';
    this.stdout = details.stdout ?? '';
    this.exitCode = details.exitCode ?? null;
    this.hostname = details.hostname ?? '';
    this.status = parseStatus(this.stderr, details.stdout ?? '');
  }
}

/** URL-encode a project's full path for use as `:id` in GitLab REST endpoints. */
export function projectId(projectPath: string): string {
  return encodeURIComponent(projectPath);
}

export function buildGlabArgs(
  host: string,
  endpoint: string,
  opts: {
    method?: 'GET' | 'POST' | 'PUT';
    fields?: Record<string, string | number | boolean>;
    paginate?: boolean;
  } = {},
): string[] {
  const { method, fields, paginate } = opts;
  if (fields && Object.keys(fields).length > 0 && !method) {
    // glab turns any -f/-F into a POST body; GET parameters belong in the query string.
    throw new Error('glab api fields require an explicit method; put GET parameters in the endpoint query string');
  }
  const args = ['api', '--hostname', host];
  if (method) args.push('-X', method);
  for (const [key, value] of Object.entries(fields ?? {})) {
    args.push(typeof value === 'string' ? '-f' : '-F', `${key}=${value}`);
  }
  if (paginate) args.push('--paginate', '--output', 'ndjson');
  args.push(endpoint);
  return args;
}

export function parseNdjson<T>(stdout: string): T[] {
  const out: T[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      throw new GlabApiError(`Failed to parse glab ndjson line: ${line.slice(0, 200)}`, {});
    }
  }
  return out;
}

export async function spawnGlabApi(args: string[], hostname: string): Promise<GlabSpawnResult> {
  // Without --hostname glab would silently target its default host.
  if (args[0] !== 'api' || args[1] !== '--hostname' || args[2] !== hostname) {
    throw new Error(`glab api args must start with api --hostname ${hostname}`);
  }
  return new Promise((resolve) => {
    const child = spawn(glabCommand(), args, {
      timeout: SPAWN_TIMEOUT_MS,
      shell: false,
      env: { ...process.env, PATH: getEnhancedPath(), NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Decode across chunk boundaries so multi-byte characters are not split.
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (data: Buffer) => {
      stdout += outDecoder.write(data);
    });
    child.stderr?.on('data', (data: Buffer) => {
      stderr += errDecoder.write(data);
    });
    child.on('close', (code) => {
      resolve({
        stdout: stdout + outDecoder.end(),
        stderr: stderr + errDecoder.end(),
        exitCode: code,
      });
    });
    child.on('error', (error) => {
      logger.warn('glab spawn error', { message: error.message });
      resolve({ stdout: stdout + outDecoder.end(), stderr: error.message, exitCode: null });
    });
  });
}

export class TtlCache {
  private entries = new Map<string, { value: string; expiresAt: number }>();

  constructor(private now: () => number = Date.now) {}

  get(key: string): string | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: string, ttlMs: number): void {
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
  }

  /** Delete every entry whose key satisfies `predicate`. */
  clearWhere(predicate: (key: string) => boolean): void {
    for (const key of this.entries.keys()) {
      if (predicate(key)) this.entries.delete(key);
    }
  }

  clear(prefix?: string): void {
    if (prefix === undefined) {
      this.entries.clear();
      return;
    }
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }
}
