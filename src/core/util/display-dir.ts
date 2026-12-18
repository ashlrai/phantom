import { homedir } from 'node:os';

/** `path` with the user's home directory contracted to `~` for display; the path itself when home is unresolvable. */
export function displayDir(path: string): string {
  try {
    const home = homedir().replace(/[/\\]+$/, '');
    if (home.length > 1 && (path === home || path.startsWith(`${home}/`))) {
      return `~${path.slice(home.length)}`;
    }
  } catch { /* no resolvable home — print the path as given */ }
  return path;
}
