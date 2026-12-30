import { getEdgeUrl } from '~/client-utils/cf-images-utils';
import { NsfwLevel } from '~/server/common/enums';
import { logToAxiom, safeError } from '~/server/logging/client';
import type {
  BadgeCosmetic,
  ContentDecorationCosmetic,
  NamePlateCosmetic,
} from '~/server/selectors/cosmetic.selector';
import {
  type CachedUserCosmeticsAndProfilePicture,
  getCosmeticsAndProfilePicturesForUsers,
} from '~/server/services/user.service';
import { withTimeoutFallback } from '~/server/utils/timeout-helpers';
import { CosmeticType, ImageIngestionStatus, MediaType } from '~/shared/utils/prisma/enums';

const VIEWER_CARD_TIMEOUT_MS = 1_500;
// The width the connector's views give a comment author's picture.
const PICTURE_WIDTH = 96;

/**
 * What fp-init says of the viewer's looks, for the composer. The shape is the one the platform's
 * comment@v1 gives a comment author; the frame checks every field and leaves out what does not fit.
 */
export type FeaturePageViewerCard = {
  username?: string;
  image?: string;
  cosmetics?: {
    decoration?: { url: string } & Pick<ContentDecorationCosmetic['data'], 'offset' | 'offsets'>;
    badge?: { url: string; name: string; animated?: boolean };
    nameplate?: NamePlateCosmetic['data'];
  };
};

const pictureUrl = (url: string) => getEdgeUrl(url, { width: PICTURE_WIDTH, optimized: true });

/**
 * Only a scanned, PG profile picture leaves the site, as in `conn_fp."ProfilePicture"`; the lookup
 * already drops one that is held, blocked or restricted. `User.image` is never sent: nothing records
 * that it was scanned.
 */
export function toViewerCard(
  username: string | undefined,
  { profilePicture, cosmetics }: CachedUserCosmeticsAndProfilePicture
): FeaturePageViewerCard {
  const worn = (type: CosmeticType) => cosmetics?.find((x) => x.cosmetic.type === type)?.cosmetic;
  const badge = worn(CosmeticType.Badge);
  const badgeData = badge?.data as BadgeCosmetic['data'] | null | undefined;
  const decoration = worn(CosmeticType.ProfileDecoration)?.data as
    | ContentDecorationCosmetic['data']
    | null
    | undefined;
  const nameplate = worn(CosmeticType.NamePlate)?.data as
    | NamePlateCosmetic['data']
    | null
    | undefined;

  const wears: NonNullable<FeaturePageViewerCard['cosmetics']> = {
    ...(decoration?.url && {
      decoration: {
        url: pictureUrl(decoration.url),
        ...(decoration.offset && { offset: decoration.offset }),
        ...(decoration.offsets && { offsets: decoration.offsets }),
      },
    }),
    ...(badge &&
      badgeData?.url && {
        badge: {
          url: pictureUrl(badgeData.url),
          name: badge.name,
          ...(badgeData.animated && { animated: true }),
        },
      }),
    ...(nameplate?.variant && {
      nameplate: {
        variant: nameplate.variant,
        ...(nameplate.color && { color: nameplate.color }),
        ...(nameplate.gradient && { gradient: nameplate.gradient }),
        ...(nameplate.animated && { animated: true }),
      },
    }),
  };

  const showPicture =
    profilePicture?.type === MediaType.image &&
    profilePicture.ingestion === ImageIngestionStatus.Scanned &&
    profilePicture.nsfwLevel === NsfwLevel.PG;

  return {
    ...(username && { username }),
    ...(showPicture && { image: pictureUrl(profilePicture.url) }),
    ...(Object.keys(wears).length > 0 && { cosmetics: wears }),
  };
}

/** The viewer's card, or their name alone when the lookup fails or is slow: the render waits on it. */
export async function getFeaturePageViewerCard(
  user: { id: number; username?: string },
  getLooks: typeof getCosmeticsAndProfilePicturesForUsers = getCosmeticsAndProfilePicturesForUsers
): Promise<FeaturePageViewerCard> {
  const nameOnly = user.username ? { username: user.username } : {};
  const card = getLooks([user.id]).then(
    (lookup) => toViewerCard(user.username, lookup(user.id)),
    (e) => {
      logToAxiom({
        name: 'feature-pages',
        type: 'warning',
        message: 'viewer card unavailable',
        error: safeError(e),
      });
      return nameOnly;
    }
  );
  return withTimeoutFallback(card, VIEWER_CARD_TIMEOUT_MS, nameOnly);
}
