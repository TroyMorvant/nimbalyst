import { spawn } from 'child_process';
import { isValidSourceHost } from './assertRepoRef';

const SSH_G_TIMEOUT_MS = 3000;

/**
 * The real hostname from `ssh -G <host>` output (one lowercase `keyword value`
 * per line), lowercased. Null when there is no `hostname` line or its value is
 * not a plain host.
 */
export function parseSshConfigHostname(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^hostname\s+(\S+)\s*$/i);
    if (match) {
      return isValidSourceHost(match[1]) ? match[1].toLowerCase() : null;
    }
  }
  return null;
}

/**
 * Resolve an SSH host alias (`Host github-work` in `~/.ssh/config`) to the
 * hostname it points at, via `ssh -G`. Spawned without a shell. Never throws:
 * an invalid host, a spawn error, a timeout or a non-zero exit all return null.
 * `ssh -G` only evaluates the config; it opens no connection.
 */
export function resolveSshHostAlias(host: string): Promise<string | null> {
  if (!isValidSourceHost(host)) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const child = spawn('ssh', ['-G', host], {
        shell: false,
        timeout: SSH_G_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let stdout = '';
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.on('error', () => finish(null));
      child.on('close', (code) => finish(code === 0 ? parseSshConfigHostname(stdout) : null));
    } catch {
      finish(null);
    }
  });
}
