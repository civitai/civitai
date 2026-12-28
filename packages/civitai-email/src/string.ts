// Vendored from the app's ~/utils/string-helpers (like slugit -> @civitai/redis). Kept here so
// the package has no app imports. Used to derive a plain-text fallback from HTML email bodies.
export function removeTags(str: string): string {
  if (!str) return '';
  // `[^<>]` (not `[^>]`) so an unterminated run of `<` can't force quadratic backtracking
  // (ReDoS) — a `<` always starts a fresh potential tag instead of being consumed mid-tag.
  const stringWithoutTags = str.replace(/<[^<>]*>/g, ' ');
  // The shell writes non-ASCII as numeric entities (encodeNonAscii); put the characters back.
  const decoded = stringWithoutTags.replace(/&#(x[0-9a-f]+|\d+);/gi, (m, code: string) => {
    const cp =
      code[0] === 'x' || code[0] === 'X' ? parseInt(code.slice(1), 16) : parseInt(code, 10);
    return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
      ? String.fromCodePoint(cp)
      : m;
  });
  const stringWithoutExtraSpaces = decoded.replace(/\s+/g, ' ');
  return stringWithoutExtraSpaces.trim();
}
