/**
 * The probe reads every ready-* and duplicate-* market replay module needs:
 * bounded, never-throwing text and prompt readers so a missing, oversized or
 * unreadable file degrades to absent rather than a wrong answer. These were
 * copied across the ready-* modules; one implementation keeps the probe
 * contract identical everywhere.
 */
import { readFile, stat } from 'node:fs/promises';

/** Text of `path` capped at `maxBytes`; null for non-files, oversize files and any read failure. */
export async function probeReadText(path: string, maxBytes: number): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** rd() semantics: text mode, strict decode, UTF-8 BOM retained (matching
 * Python's open(..., encoding='utf-8')), \r\n and \r collapse to \n,
 * whole file, '' on any failure — the same probe duplicate-request applies. */
export async function probeReadPrompt(path: string): Promise<string> {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return decoder.decode(await readFile(path)).replace(/\r\n?/g, '\n');
  } catch {
    return '';
  }
}
