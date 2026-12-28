// Runs a CLI command without a shell.
import { execFile } from 'node:child_process';

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {{timeout?: number, cwd?: string, env?: object}} [opts]
 * @returns {Promise<{ok: boolean, code: number, stdout: string, stderr: string, missing: boolean, timedOut: boolean}>}
 */
export function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: opts.timeout ?? 30_000, cwd: opts.cwd, env: opts.env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      // Node kills the child on timeout and also when output exceeds maxBuffer. Not error.killed:
      // error is null when the command catches SIGTERM and exits 0.
      const timedOut = child.killed && error?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      resolve({ ok: !error, code, stdout, stderr, missing: error?.code === 'ENOENT', timedOut });
    });
  });
}
