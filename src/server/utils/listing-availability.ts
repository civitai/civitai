import { Availability } from '~/shared/utils/prisma/enums';

/** The availability the models and 3D models feeds list only to moderators and on the owner's own listing. */
export const OWNER_ONLY_LISTING_AVAILABILITY = Availability.Private;
