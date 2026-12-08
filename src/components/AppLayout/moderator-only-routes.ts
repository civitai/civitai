const MODERATOR_ONLY_PREFIXES = ['/moderator', '/apps/review'];

/** Pages only moderators reach (`/apps/review` is gated by `isAppReviewer`). They get no app footer. */
export function isModeratorOnlyRoute(pathname: string) {
  return MODERATOR_ONLY_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}
