import type { SessionUser } from '~/types/session';
import type { ListingVisibilityRead } from '~/server/services/blocks/app-listing-visibility.service';
import {
  viewerSeesListingVisibility,
  type AppListingVisibility,
  type ListingAudienceFloor,
} from '~/shared/utils/app-listing-visibility';

/**
 * THE RUN GATE FOR A PAGE APP'S LISTING LEVEL: may this viewer run an APPROVED page app, as far
 * as its listing's visibility level is concerned?
 *
 * 🔴 WHY IT EXISTS. The run page (`/apps/run/<slug>`) and the page-token mint resolved an app by
 * its BLOCK status only (`status = 'approved'`), so a listing restricted to moderators, testers
 * or its owner was hidden from the store while anyone signed in who held the slug could still
 * open and run it. Both callers now ask this, AFTER their approved-only resolve, and a refusal
 * is folded into that resolve's own `null` so it reaches exactly the not-found response a
 * missing slug gets (no existence oracle).
 *
 * THE RULE, in order:
 *   1. NO LEVEL ⇒ admitted. An unset level (`NULL`), an app with no listing row at all, and the
 *      manual-apply column being absent all read `visibility: null`, and all keep the
 *      pre-feature behaviour: the approved block runs. For an approved listing that is also
 *      what the store does with an unset level (`listingVisibleInStore`); an app with no
 *      listing expresses no restriction, so there is nothing to apply.
 *   2. The viewer's AUDIENCE FLOOR admits the level, by `viewerSeesListingVisibility` — the
 *      same cohort predicate the store's level gate is built from (`listingVisibleInStore`,
 *      `visibilitiesVisibleTo` → `listingLevelVisibilityFilter`). `public` admits everyone the
 *      run page admits, `testers` the tester cohort and moderators, `moderators` moderators.
 *   3. A MODERATOR is admitted whatever the level, `private` included (review and moderation).
 *   4. The app's OWNER or an ACCEPTED COLLABORATOR is admitted whatever the level, so an owner
 *      can run their own restricted app. The same audience `blocks.getAppDetail` admits.
 *   Otherwise refused.
 *
 * ⚠️ ONLY THE LEVEL, NOT THE LISTING'S STATUS OR REVIEW CEILING. The run path's review gate is
 * the BLOCK's `approved` status, which both callers already require; the store additionally
 * hides a listing whose own status is not `approved`. For the normal case (an approved block
 * behind an approved listing) the two give the same answer — `listingVisibleInStore` with
 * `status: 'approved'` reduces to rule 1 + rule 2. Applying the listing's status as well would
 * stop approved apps running whenever their listing sits in some other state, which is a
 * different change from restricting by level.
 *
 * ⚠️ WHY THIS IS NOT `appBlockDetailVisibleTo` (`blocks.router.ts`), which admits the same
 * three audiences for `blocks.getAppDetail`. That gate guards the app's DETAILS, so it follows
 * the store detail exactly: no listing ⇒ refused, and the listing's own status applies through
 * `listingVisibleInStore`. This one guards RUNNING an already-approved block, where both of
 * those would refuse apps that run today (an app with no listing row; an approved block whose
 * listing sits in re-review). So the two differ on exactly those two inputs, on purpose; the
 * cohort rule underneath both is the same function, `viewerSeesListingVisibility`.
 *
 * Steps 3–4 come after the floor check so the common case (an unset or `public` level) never
 * pays the role lookup's database read.
 */
export async function listingLevelAdmitsPageRun(args: {
  visibility: AppListingVisibility | null;
  isModerator: boolean;
  resolveFloor: () => Promise<ListingAudienceFloor>;
  hasAppRole: () => Promise<boolean>;
}): Promise<boolean> {
  if (args.visibility === null) return true;
  if (viewerSeesListingVisibility(await args.resolveFloor(), args.visibility)) return true;
  if (args.isModerator) return true;
  return args.hasAppRole();
}

/**
 * {@link listingLevelAdmitsPageRun} with its real inputs: the viewer's floor from
 * `resolveViewerAudienceFloor` and the owner/collaborator role from `resolveAppAccess`.
 *
 * `level` is the caller's `readAppBlockListingVisibility` read, taken as an argument so the
 * run page can issue it concurrently with its block resolve.
 *
 * Both dependencies are imported at the call, as the mint's other branches do, so neither the
 * flag module nor the listing-access graph loads on the mint's import path.
 */
export async function pageAppRunVisibleTo(args: {
  appBlockId: string;
  level: ListingVisibilityRead;
  viewer: SessionUser | undefined;
  db: 'read' | 'write';
}): Promise<boolean> {
  const { appBlockId, viewer } = args;
  return listingLevelAdmitsPageRun({
    visibility: args.level.visibility,
    isModerator: viewer?.isModerator === true,
    resolveFloor: async () => {
      const { resolveViewerAudienceFloor } = await import('~/server/services/app-blocks-flag');
      return resolveViewerAudienceFloor({ user: viewer });
    },
    hasAppRole: async () => {
      if (!viewer) return false;
      const [{ resolveAppAccess }, { dbRead, dbWrite }] = await Promise.all([
        import('~/server/services/blocks/app-access.service'),
        import('~/server/db/client'),
      ]);
      const access = await resolveAppAccess(
        appBlockId,
        viewer.id,
        args.db === 'write' ? dbWrite : dbRead
      );
      return !!access?.role;
    },
  });
}
