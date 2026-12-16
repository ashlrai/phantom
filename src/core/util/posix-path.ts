import { sep } from 'node:path';

/**
 * `path` with the platform separator rewritten to `/` for display and
 * forward-slash matching (glob, marker sets, `~/...` rendering). Identity on
 * POSIX; a backslash in a POSIX filename is a real character and is preserved.
 */
export function toPosixPath(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/');
}
