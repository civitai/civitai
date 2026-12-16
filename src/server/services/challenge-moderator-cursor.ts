// Keyset cursor for the moderator challenge list, ordered by startsAt DESC, id DESC.
export function buildModeratorChallengeCursor(item: { startsAt: Date; id: number }) {
  return `${item.startsAt.toISOString()}:${item.id}`;
}

export function parseModeratorChallengeCursor(cursor: string | undefined) {
  if (!cursor) return null;
  const lastColon = cursor.lastIndexOf(':');
  if (lastColon === -1) return null;
  const startsAt = new Date(cursor.slice(0, lastColon));
  const id = parseInt(cursor.slice(lastColon + 1), 10);
  if (isNaN(id) || isNaN(startsAt.getTime())) return null;
  return { startsAt, id };
}
