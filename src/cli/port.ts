/**
 * Shared --port validation and listen-error messages for the local web
 * commands (`phm serve`, `phm verse`). Callers keep their own parsing loops
 * and exit codes (2 for usage errors, 1 for runtime failures).
 */
import { cliErrorMessage, reportCliError } from './errors.js';

type ServerCommand = 'serve' | 'verse' | 'console';

/**
 * Validate a `--port` value as an integer in 1..65535.
 * Returns `{ n }` or `{ error }` with a user-facing message.
 */
export function parsePortArg(raw: string | undefined, command: ServerCommand): { n: number } | { error: string } {
  const example = `Run \`phm ${command} --port 7878\`.`;
  if (raw === undefined) {
    return { error: `The --port flag is missing its value. Use a port from 1 to 65535. ${example}` };
  }
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1 || n > 65535) {
    return { error: `Invalid --port value. Use a whole number from 1 to 65535. ${example}` };
  }
  return { n };
}

/**
 * Map a listen() failure to a one-line, actionable message. Returns null when
 * the error is not a known bind failure so callers fall back to their generic
 * message.
 */
export function describeListenError(err: unknown, port: number, command: ServerCommand): string | null {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  const retry = `Run \`phm ${command} --port ${port === 7878 ? 7879 : 7878}\` to try another port.`;
  if (code === 'EADDRINUSE') {
    return `Phantom could not start on port ${port} because another process is using it. ${retry}`;
  }
  if (code === 'EACCES') {
    return `Phantom could not start on port ${port} because the operating system denied access. ${retry}`;
  }
  return null;
}

export function reportListenError(error: unknown, port: number, command: ServerCommand): void {
  reportCliError(describeListenError(error, port, command) ??
    `The ${command} server could not start on port ${port}. ${cliErrorMessage(error)}\n` +
    `Run \`phm --debug ${command} --port ${port}\` to see where startup failed.`, error);
}
