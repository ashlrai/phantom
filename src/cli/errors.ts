import { scrubSecrets } from '../core/util/scrub-secrets.js';
import { isTty, makeColors } from './ui.js';

const STACK_FRAME = /^\s+at /;

export function cliErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const lines = message.split(/\r?\n/);
  const stackStart = lines.findIndex(line => STACK_FRAME.test(line));
  return scrubSecrets((stackStart === -1 ? lines : lines.slice(0, stackStart)).join('\n'));
}

export function reportCliError(message: string, error: unknown): void {
  console.error(makeColors(isTty()).red('error: ') + message);
  if (process.argv[2] === '--debug' && error instanceof Error) {
    const frames = error.stack?.split(/\r?\n/).filter(line => STACK_FRAME.test(line));
    if (frames?.length) console.error(scrubSecrets(frames.join('\n')));
  }
}
