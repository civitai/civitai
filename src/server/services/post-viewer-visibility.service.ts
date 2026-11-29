import type { Context } from '~/server/createContext';
import { credentialViews, type BearerCredential } from '~/server/auth/full-user-credential';
import { dbWrite } from '~/server/db/client';
import type { GetByIdInput } from '~/server/schema/base.schema';
import { getPostDetail } from '~/server/services/post.service';
import type { CredentialViews } from '~/server/auth/full-user-credential';
import { postDetailReader } from '~/server/services/post-detail-visibility';
import { postTextGateRowSql } from '~/server/services/post-text-hold';
import { isPostTextShownToViewer } from '~/server/services/post-text.service';
import { amIBlockedByUser } from '~/server/services/user.service';
import { throwNotFoundError } from '~/server/utils/errorHandling';
import { storylineReaderLevel } from '~/server/utils/storyline-reader-level';
import type { SessionUser } from '~/types/session';

/**
 * The post as `post.get` serves it, or NOT_FOUND unless the viewer may see it: `getPostDetail`'s
 * visibility plus the owner's block of a non-moderator viewer.
 */
export async function assertPostVisibleToViewer({
  id,
  user,
  views,
}: GetByIdInput & { user?: SessionUser; views?: CredentialViews }) {
  const post = await getPostDetail({ id, user: postDetailReader(user, views) });
  if (!post) throw throwNotFoundError();
  if (user && !user.isModerator) {
    const blocked = await amIBlockedByUser({ userId: user.id, targetUserId: post.user.id });
    if (blocked) throw throwNotFoundError();
  }
  return post;
}

/**
 * NOT_FOUND unless `post.get` would serve this text to the viewer: the flag, the post's gate, then
 * the row rule `getPostTextsForViewer` applies. A text's comment thread is readable exactly there.
 */
export async function assertPostTextVisible(
  textId: number,
  ctx: Pick<Context, 'user' | 'features' | 'req'> & BearerCredential & { apiKeyId?: number | null }
) {
  if (!ctx.features?.storylineText) throw throwNotFoundError('Text not found');
  // Post, rating and the hidden decision in one primary statement (`postTextGateRowSql`).
  const [text] = await dbWrite.$queryRaw<{ postId: number; nsfwLevel: number; hidden: boolean }[]>(
    postTextGateRowSql(textId)
  );
  if (!text) throw throwNotFoundError('Text not found');
  const views = credentialViews(ctx);
  const post = await assertPostVisibleToViewer({ id: text.postId, user: ctx.user, views });
  const seesAll =
    !!ctx.user && ((views.asOwner && ctx.user.id === post.user.id) || views.asModerator);
  if (
    !isPostTextShownToViewer(
      { nsfwLevel: text.nsfwLevel, refused: false, csamHeld: text.hidden },
      {
        browsingLevel: storylineReaderLevel(ctx, undefined),
        seesAll,
      }
    )
  )
    throw throwNotFoundError('Text not found');
  return { postId: text.postId };
}
