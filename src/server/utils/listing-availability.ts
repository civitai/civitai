import { Availability } from '~/shared/utils/prisma/enums';

/**
 * The availability no feed lists to anyone but a moderator or the owner. The models feed shows it
 * to the owner only when the owner asks for it by `availability`; the 3D feed on the owner's own listing.
 */
export const OWNER_ONLY_LISTING_AVAILABILITY = Availability.Private;
