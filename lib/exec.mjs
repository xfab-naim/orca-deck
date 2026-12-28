// Runs a CLI command without a shell.
import { execFile } from 'node:child_process';

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {{timeout?: number, cwd?: string, env?: object}} [opts]
 * @returns {Promise<{ok: boolean, code: number, stdout: string, stderr: string}>}
 */
export function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeout ?? 30_000, cwd: opts.cwd, env: opts.env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ ok: !error, code, stdout, stderr, missing: error?.code === 'ENOENT' });
    });
  });
}
