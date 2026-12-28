import type * as z from 'zod';

/**
 * Who a moderation-log row names for a save: the moderator behind an impersonated session, else the
 * session user when they are a moderator. `undefined` means the save writes no moderation-log row.
 */
export function moderatorActor({
  id,
  isModerator,
  impersonatedBy,
}: {
  id: number;
  isModerator?: boolean;
  impersonatedBy?: number | null;
}) {
  return impersonatedBy ?? (isModerator ? id : undefined);
}

/** `undefined` = not sent, so not edited. */
export function nameEdited(stored: string | null | undefined, sent: string | null | undefined) {
  if (sent === undefined) return false;
  return (stored ?? '').trim() !== (sent ?? '').trim();
}

export function wordsEdited(stored: string[] | null | undefined, sent: string[] | undefined) {
  if (sent === undefined) return false;
  const key = (words: string[]) => [...new Set(words)].sort().join('\n');
  return key(stored ?? []) !== key(sent);
}

/**
 * The stored HTML went through the field's sanitizer once at its own save, the sent HTML once more on
 * the way in, and one pass is not idempotent: compare after two passes on both sides, or a resave of
 * an untouched description reads as an edit.
 */
export function htmlEdited(
  sanitizer: z.ZodType,
  stored: string | null | undefined,
  sent: string | null | undefined
) {
  if (sent === undefined || sent === stored) return false;
  const pass = (value: string) => {
    const result = sanitizer.safeParse(value);
    return result.success ? String(result.data ?? '') : value;
  };
  const normalised = (value: string | null | undefined) => pass(pass(value ?? ''));
  return normalised(stored) !== normalised(sent);
}
