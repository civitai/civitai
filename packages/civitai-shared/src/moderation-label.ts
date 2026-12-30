/**
 * Labels are orchestrator-side configuration, not a code-owned enum — the same label
 * arrives as `young` from one surface and `Young` from another. An exact-match
 * comparison therefore matches nothing for a casing this side does not control, and a
 * policy that matches nothing enforces nothing. Trim before lowercasing: leading
 * whitespace has the same fail-open effect and is invisible in a log.
 */
export function normalizeLabel(label: string): string {
  return label.trim().toLowerCase();
}
