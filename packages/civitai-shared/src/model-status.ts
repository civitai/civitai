/**
 * Model and version statuses an owner can't republish from; only a moderator can lift them. `Deleted`
 * is set by an owner's delete as well as a moderator's.
 */
export const MOD_PUBLISH_ONLY_STATUSES = ['UnpublishedViolation', 'Deleted'] as const;
