export function jobIdFromMergeTitle(title: string | null | undefined): string | null {
  // Reject an overlong ID even if a hyphen would let the word boundary match a prefix.
  return title?.match(/^bridge(?:\([^)]*\))?:\s*(RQ-(?![A-Z0-9-]{81})[A-Z0-9-]{3,80})\b/)?.[1] ?? null;
}
