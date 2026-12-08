import { Availability } from '~/shared/utils/prisma/enums';

/** The availability a feed lists only to the owner and moderators: the models and 3D models feeds. */
export const OWNER_ONLY_LISTING_AVAILABILITY = Availability.Private;
