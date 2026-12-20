/**
 * Model and version statuses an owner can't republish from; only a moderator can lift them. `Deleted`
 * is set by an owner's delete as well as a moderator's. The order is part of the Knights image-gate view's
 * SQL, which is checked in and compared word for word.
 */
export const MOD_PUBLISH_ONLY_STATUSES = ['Deleted', 'UnpublishedViolation'] as const;
