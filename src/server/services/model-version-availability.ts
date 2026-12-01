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

/**
 * The early-access publish writes Public over every version it publishes. For one that was already
 * live and Private or Unsearchable, what to write back: what a save would keep. `null` when there is
 * nothing to put back.
 */
export function availabilityToRestoreAfterPublish(
  stored: { status: ModelStatus; availability: Availability } | undefined,
  modelAvailability: Availability
): Availability | null {
  if (
    stored?.status !== ModelStatus.Published ||
    (stored.availability !== Availability.Private &&
      stored.availability !== Availability.Unsearchable)
  )
    return null;
  return versionAvailabilityOnSave(stored, modelAvailability) ?? stored.availability;
}
