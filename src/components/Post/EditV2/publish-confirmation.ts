/** A summary CivBot showed: its code, the reply it was shown in, and the draft it covered. */
export type PendingPublish = { code: string; reply: number; fingerprint: string };

export type ConfirmationDecision = { allow: true } | { refuse: string };

/**
 * Whether `publish_post` may publish with `confirmation` in `reply`. The code has to be the latest
 * summary's, and the reply a later one than the summary's: a new reply only starts when the user sends
 * a message, so the assistant cannot show the summary and publish without hearing back.
 */
export function confirmationDecision(
  pending: PendingPublish | null,
  confirmation: string,
  reply: number
): ConfirmationDecision {
  if (!pending || confirmation !== pending.code)
    return {
      refuse:
        'That is not the code of the latest summary. Call publish_post without a confirmation to get one, and ask the user.',
    };
  if (reply <= pending.reply)
    return { refuse: 'Show the user the summary and wait for them to say yes before publishing.' };
  return { allow: true };
}

/** What a confirmation covers: publishing anything else needs a new summary and a new yes. */
export const draftFingerprint = (
  post: { title: string | null; detail: string | null; tags: { name: string }[] },
  mediaIds: number[]
) => JSON.stringify([post.title, post.detail, post.tags.map((tag) => tag.name).sort(), mediaIds]);
