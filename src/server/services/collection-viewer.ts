import type { BearerCredential } from '~/server/auth/full-user-credential';
import { credentialViews } from '~/server/services/oauth/enforce-token-scope';
import {
  canSeeCollectionDetails,
  createEmptyPermissions,
  getCollectionById,
  getUserCollectionPermissionsById,
} from '~/server/services/collection.service';
import { canSeeSongs } from '~/server/services/song-visibility-sql';
import { CollectionType } from '~/shared/utils/prisma/enums';
import type { SessionUser } from '~/types/session';

type ViewerCtx = BearerCredential & {
  apiKeyId?: number | null;
  user?: { id: number; isModerator?: boolean } | null;
};

/**
 * A collection's permissions for this request, and the collection when they let the viewer see its
 * details (null otherwise). Moderator rights and the owner's cover view hold only on a session or a
 * full-access key.
 */
export async function readCollectionForViewer(ctx: ViewerCtx, id: number) {
  const views = credentialViews(ctx);
  const permissions = await getUserCollectionPermissionsById({
    id,
    userId: ctx.user?.id,
    isModerator: views.asModerator,
  });
  if (!canSeeCollectionDetails(permissions)) return { permissions, collection: null };
  // A signed-in caller without the owner's view sees covers as a stranger does, but is still told a
  // hidden one is there, so an edit leaves it in place.
  const collection = await getCollectionById({
    input: { id },
    viewer: views.asOwner ? ctx.user : ctx.user ? {} : undefined,
  });
  // A playlist holds songs: until music is public it is there only for its owner and for viewers
  // who can see songs, and answers as missing to anyone else.
  if (collection.type === CollectionType.Music) {
    const viewer = views.asOwner || views.asModerator ? ctx.user ?? undefined : undefined;
    if (
      !canSeeSongs(viewer as SessionUser | undefined, views.asModerator) &&
      viewer?.id !== collection.userId
    )
      return { permissions: createEmptyPermissions(id), collection: null };
  }
  return { permissions, collection };
}
