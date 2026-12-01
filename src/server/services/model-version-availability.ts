import { Availability, ModelStatus } from '~/shared/utils/prisma/enums';

/**
 * A save gives a version its model's availability, but never raises a live or scheduled one above a
 * stored Private or Unsearchable: a moderator may have set it. A Private model still lowers it.
 * `undefined` leaves the stored value.
 */
export function versionAvailabilityOnSave(
  locked: { status: ModelStatus; availability: Availability } | undefined,
  modelAvailability: Availability
): Availability | undefined {
  if (
    !locked ||
    (locked.status !== ModelStatus.Published && locked.status !== ModelStatus.Scheduled)
  )
    return modelAvailability;
  if (locked.availability === Availability.Private) return undefined;
  if (locked.availability === Availability.Unsearchable)
    return modelAvailability === Availability.Private ? Availability.Private : undefined;
  return modelAvailability;
}
