import { Center, Divider, Drawer, Group, Loader, Stack, Text } from '@mantine/core';
import { IconShieldLock } from '@tabler/icons-react';
import { ScopeConsentList } from '~/components/Apps/ScopeConsentList';
import { AppActivityPanel } from '~/components/Apps/AppActivityPanel';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { scopeGrantEmptyScopeLabel } from '~/shared/constants/app-surface-provenance';
import { trpc } from '~/utils/trpc';

/**
 * Run-frame "Permissions & activity" surface — a per-app transparency panel
 * opened from the App Block host chrome (`AppBlockChrome` ⋯ menu). Scoped to a
 * SINGLE app (`appBlockId`), it shows the viewer:
 *
 *   1. The JWT scopes they've granted THIS app (`blocks.listMyScopeGrants`,
 *      filtered to this app, rendered via the shared `ScopeConsentList` — the same
 *      component the /apps/activity "Apps & permissions" tab uses, which renders the
 *      plain-language permission rows and adds the per-scope REVOKE control, the app-level
 *      "permissions last changed" line and the revoke failure notice).
 *   2. A per-app action audit timeline (`AppActivityPanel` with the `appBlockId`
 *      drill-down — Buzz attribution + scope-gated call audit interleaved).
 *
 * VIEWER-SCOPED: both feeds are the current viewer's OWN data. The run page is a
 * stateless page-mint that anonymous viewers can open, so we gate the (protected)
 * queries on an authenticated session and render a friendly empty state for anon.
 *
 * The body (with its query hooks) only mounts while the drawer is `opened` — so
 * the parent chrome can render this on every run-frame without firing the queries
 * until the user actually opens the panel. (Also keeps `AppBlockChrome`'s own
 * component tests network-free: a closed drawer calls no tRPC hooks.)
 *
 * 🔴 THE FEED'S `App` COLUMN IS PLAIN TEXT HERE, NOT A STORE LINK, AND THAT IS A DECISION
 * RATHER THAN AN OMISSION. `AppActivityPanel` gained a link from the app name to
 * `/apps/store-preview/<slug>`; this drawer is mounted OVER A RUNNING FULL-PAGE APP, so
 * that link would be a TOP-LEVEL navigation out of whatever the user was doing inside it
 * — triggered from a panel they opened to read, with no warning and no way back to their
 * in-app state. The panel suppresses it whenever it is in per-app drill-down mode
 * (`linkable={!appBlockId}`), which is exactly the mode this drawer uses; the column is a
 * label there anyway, since every row is the same app. Not a `target="_blank"`: a second
 * rendering of one column is how the two come to disagree. Pinned by
 * `AppPermissionsActivityDrawer.browser.test.tsx`.
 */
export function AppPermissionsActivityDrawer({
  appBlockId,
  appName,
  opened,
  onClose,
}: {
  appBlockId: string;
  appName?: string;
  opened: boolean;
  onClose: () => void;
}) {
  return (
    <Drawer
      opened={opened}
      onClose={onClose}
      position="right"
      size="md"
      title={
        <Group gap="xs" wrap="nowrap">
          <IconShieldLock size={18} stroke={1.5} />
          <Text fw={600}>Permissions &amp; activity</Text>
        </Group>
      }
      data-testid="app-permissions-activity-drawer"
    >
      {/* Mount the query-bearing body only while open (Mantine unmounts a closed
          Drawer's children too, but gating here is explicit + keeps a closed
          chrome hook-free). */}
      {opened && <DrawerBody appBlockId={appBlockId} appName={appName} />}
    </Drawer>
  );
}

function DrawerBody({ appBlockId, appName }: { appBlockId: string; appName?: string }) {
  const currentUser = useCurrentUser();
  const isAuthed = currentUser != null;

  const grantsQuery = trpc.blocks.listMyScopeGrants.useQuery(undefined, { enabled: isAuthed });
  const grant = grantsQuery.data?.find((g) => g.appBlockId === appBlockId);

  return (
    <Stack gap="lg">
      {appName && (
        <Text size="sm" c="dimmed">
          The permissions <strong>{appName}</strong> carries through your own installs and consents,
          and what it has done recently. Only you can see this.
        </Text>
      )}

      <Stack gap="xs">
        {/* "…from your installs and consents". #4722 narrowed this to "from your installs"
            because the section's only source WAS install-backed; `listMyScopeGrants` now also
            enumerates live `app_user_scope_grants` rows, so install-only is the narrow
            overstatement in the other direction. Still not the bare "Granted permissions"
            #4722 rejected: the list below is the app's EFFECTIVE set
            (`manifest.scopes ∩ approved_scopes`), not the user's granted set — see the comment
            on `ScopeConsentList` below. */}
        <Text fw={600} size="sm">
          Permissions from your installs and consents
        </Text>
        {!isAuthed ? (
          <Text size="xs" c="dimmed" fs="italic">
            Sign in to see the permissions you&apos;ve granted this app.
          </Text>
        ) : grantsQuery.isLoading ? (
          <Center py="md">
            <Loader size="sm" />
          </Center>
        ) : grantsQuery.isError && !grant ? (
          /* 🔴 AN ERROR BRANCH, BECAUSE WITHOUT ONE A FAILED READ ASSERTED A DENIAL. On a query
             error `data` is `undefined` and `isLoading` is `false`, so this fell straight through
             to the permission list with `scopeGrantEmptyScopeLabel('activity')` — a sentence about
             what the viewer has and has not granted. The client cannot make a claim about the
             viewer's record from a read that failed, and the previous hard-coded string was
             record-shaped ("No permissions recorded …") so it survived the same state; the
             origin-derived label is a stronger factual claim and needs the branch the old one
             did not. Same defect, same fix, in `src/pages/apps/activity.tsx`.

             🔴 NOT BARE `isError` — it is ALSO TRUE FOR A FAILED REFETCH, AND react-query RETAINS
             `data` IN THAT STATE. Measured in the installed `@tanstack/query-core@5.101.0`
             (`build/modern/queryObserver.js:331,334`): `isRefetchError: isError && hasData`,
             `isLoadingError: isError && !hasData`. This arm sits BEFORE the list arm, so a bare
             `isError` replaced a complete valid grant list with a read-failure sentence.

             🔴 AND THE TEST IS `grant`, NOT `grantsQuery.data` — THE THING THIS COMPONENT ACTUALLY
             CONSUMES. `data` retained from a prior success that did NOT contain this app, plus a
             failed refetch, left `!grantsQuery.data` false and fell through to
             `scopeGrantEmptyScopeLabel(grant?.origin ?? 'activity')`: a DENIAL about this app drawn
             from a read that failed, which is verbatim what this branch exists to prevent.
             ⚠️ AN EARLIER REVISION DEFENDED `!grantsQuery.data` AGAINST `isLoadingError` — "also
             `false` when an error leaves `data` undefined". That INVERTED the library's definition
             (it is TRUE in exactly that state, per the line cited above), and since `grants` is
             array-or-undefined, `isError && !grantsQuery.data` WAS `isLoadingError` — so the
             sentence argued against the expression it had chosen. Deleted, not reworded: the
             predicate no longer needs defending against a flag it is not.

             REACHABLE INDIRECTLY, AND THE MECHANISM IS NOT "THE ACTIVITY PAGE'S TOGGLE": the only
             two `listMyScopeGrants.invalidate()` sites are `src/pages/apps/activity.tsx` `:111` and
             `:414`, and this drawer is mounted from exactly ONE place —
             `src/components/AppBlocks/IframeHost.tsx` — never from that page. It has no automatic
             refetch either (`staleTime: Infinity`, `refetchOnWindowFocus: false` in
             `src/utils/trpc.ts`). The path is therefore: an activity-page invalidate whose refetch
             fails (the batch cohort retries ZERO times — `queryRetry`) leaves the query
             error-and-stale in the shared cache, and a LATER drawer mount observes that state.
             Same defect, different predicate, in `src/pages/apps/activity.tsx`. */
          <Text size="xs" c="dimmed" fs="italic">
            We couldn&apos;t load this app&apos;s permissions just now. That is a problem reading
            them, not a statement about what you have granted.
          </Text>
        ) : (
          /* 🔴 THE EMPTY LABEL IS NOT "no permissions granted", AND THE PANEL BELOW IS WHY.
             `grant` is `grants.find(g => g.appBlockId === appBlockId)` over
             `listMyScopeGrants`.
             ⚠️ THE PREVIOUS SENTENCE HERE — "whose only source is the viewer's OWN
             `block_user_subscriptions` rows" — WAS TRUE WHEN #4722 WROTE IT AND IS NOW FALSE.
             That function also enumerates `app_user_scope_grants` rows (⚠️ "live (non-revoked)"
             retracted — 4990 dropped the `revoked_at` skip), so
             a full-page app the viewer CONSENTED to now resolves here instead of falling
             through to the empty label. The contradiction #4722 described — this half claiming
             the viewer granted nothing while `AppActivityPanel` below listed that same app's
             scope-gated calls — is fixed at the source rather than described.
             The label still matters for what remains: an app with NEITHER an install NOR a
             consent grant, where absence of a row is still not absence of access.

             🔴 `grant.scopes` IS THE APP'S EFFECTIVE SET — `manifest.scopes ∩
             AppBlock.approved_scopes`, computed by the shared `effectiveBlockScopes` helper
             (`src/shared/constants/block-effective-scopes.ts`) — NOT THE VIEWER'S GRANTED SET.

             ⚠️ TWO EARLIER REVISIONS OF THIS COMMENT WERE WRONG ABOUT WHICH SET THIS IS, and the
             second was wrong about WHY. It first said "MANIFEST-DECLARED SET"; it then said
             "APPROVED SET … the set the MINT honours", citing `block-registry.service.ts`'s "The
             mint sources scopes from `approvedScopes` … NEVER the raw manifest". That sentence was
             MISAPPLIED, not misquoted: it is true of exactly TWO of the FOUR scope-sourcing
             sites — the OWNED-NON-APPROVED dev-tunnel mint, resolved by
             `resolveOwnedNonApprovedPageBlock`, in whose docblock it sits and which really does
             `clampTunnelDeclaredScopes(app.approvedScopes)`; and the PHASE 3 private-run mint's
             `clampPrivateRunScopes(app.approvedScopes, …)`. ⚠️ "The dev-tunnel author
             mint" does NOT identify either: the OTHER dev-tunnel author mint
             (`resolveDevPageBlockForAuthor`) sources
             `clampTunnelDeclaredScopes(app.scopes)` — the author's own declared manifest, never
             the column. ⚠️ The anchors are IDENTIFIERS, not line numbers: this comment used to
             cite `:650` and `:469` and both had drifted. The canonical ledger is
             `src/shared/constants/block-effective-scopes.ts`. The PRODUCTION
             run-token mint — the one the apps listed here use — builds
             the signed set FROM THE MANIFEST (`requestedScopes = knownManifestScopes`) with
             `approved_scopes` as an all-or-nothing 403 veto. Nothing displayed here is "what the
             mint will issue a token for" in any case: that mint refuses unless
             `status === 'approved'`, and `listMyScopeGrants` has NO status filter, so this list
             routinely renders apps no production token can be minted for at all.

             ⚠️ A THIRD CLAIM IS DELETED RATHER THAN REPHRASED: there is NO per-scope
             moderator-narrowing mechanism, so `approvedScopes ⊆ manifest.scopes` is NOT an
             invariant and "a moderator narrowed the approval" was never a reachable reason for a
             divergence. The approve paths write `approvedScopes = manifestScopes` verbatim
             (`publish-request.service.ts`), and that flow is the only writer. The claim that the
             two columns are therefore always replaced together is also false — see
             `src/server/services/blocks/app-listing.service.ts`, which carries the same
             retraction and names the counterexample: `src/pages/api/v1/developer/
             block-manifests.ts` replaces `manifest` + `version` and sets `status: 'pending'`
             WITHOUT touching `approved_scopes`. That publisher-push path is the ONLY source of
             skew, and it skews BOTH ways — v2 adding a scope leaves the approval narrower, v2
             dropping one leaves the approval naming a scope the manifest no longer requests.
             The intersection is the only set that is correct in both rows, which is why it is
             what this list now shows.

             ⚠️ AN EARLIER REVISION ALSO SAID "granted ⊆ manifest BY CONSTRUCTION". THAT IS FALSE;
             the containment holds only AT GRANT TIME. Two writes break it afterwards, and they
             compose: `recordScopeGrant` UNIONS on re-consent (`grantedScopes = existing ∪
             incoming`, `scope-grant.service.ts:232` and `:263`); meanwhile an approved
             subsequent version replaces `manifest` + `approvedScopes` in place on the same
             `AppBlock` row, while the grant is unique on `(userId, appBlockId)` and survives. So
             a publisher who DROPS a scope in v2 leaves the viewer holding a granted scope that
             is in neither the manifest nor `approvedScopes`.
             ⚠️ THE CLAUSE "and nothing ever writes a non-null `revoked_at`, so the granted set
             only GROWS" IS RETRACTED, not merely trimmed — it was true when written and the
             per-scope revoke falsified it. `revokeScopes` (`scope-grant.service.ts`) writes
             `granted_scopes ← prior ∖ incoming` and sets `revoked_at` whenever that leaves the
             set empty, so the granted set now SHRINKS too. The surviving half of the argument is
             the one that matters here and is unaffected: the union on re-consent plus an
             in-place manifest replacement still breaks containment in the direction this
             paragraph is about.

             Consequence for this list, in BOTH directions. It OVERSTATES when the effective set
             is wider than what the viewer granted (the ordinary case). It UNDERSTATES when a
             version removed a scope the viewer still holds — and the intersection does not fix
             that direction, because the dropped scope is absent from the manifest too. The
             understatement is the direction a "permissions you granted" surface most needs to
             show, since nothing else reveals it and a later version re-declaring that scope is
             signed through by `partitionByConsent` with NO fresh prompt.

             Pre-existing, and STILL NOT changed here — but the REASON has changed and the old one
             is retracted. It used to read: *"`grantedScopes` is not on `ScopeGrantSurface` at all,
             and it is EMPTY for an install-backed row carrying no consent grant, so showing it is
             a new field plus a per-row choice of which set to show — not a swap."* The first
             clause is now FALSE: phase 2 added `grantedScopes`, `revokedScopes`, `scopesRevokedAt`
             and `revokableScopes` to that type, and phase 3 reads two of them right here — THREE
             since 4990, which threads `grantedScopes` through as well (a control needs the app's
             consent-gated set AND the viewer's own grant; see `ScopeGrantSurface.revokableScopes`).
             What remains true is the rest, and it is still why the ROW LIST is the app-side
             intersection: `grantedScopes` is empty for an install-backed row carrying no consent
             grant, so rendering it as the list would show nothing for exactly the population that
             has access. The per-row CONSENT STATE — which is what a revoke control needs — is
             served from `revokableScopes`/`revokedScopes` without changing which rows exist. See
             `ScopeGrantSurface.grantedScopes`, which settles the same question from the server
             side and reaches the same split. */
          /* 🔴 THE `emptyLabel` IS NOW ORIGIN-DERIVED, AND THE HARD-CODED STRING IT REPLACES WAS
             WRONG FOR TWO OF THE THREE ROW CLASSES. It read "No permissions recorded from an
             install or consent for this app", which is right when there is no row at all and
             right for an activity-only row, but FALSE for an `install`/`consent` row whose
             effective set happens to be empty — the viewer did install or consent, and the
             sentence denies it. `scopeGrantEmptyScopeLabel` is the single owner of both
             sentences, shared with `src/pages/apps/activity.tsx`, so this sibling cannot drift
             from it again: the identical sentence on that page was corrected once while this one
             was missed, and then this one was corrected while that one was missed.

             NO ROW AT ALL still falls back to `'activity'`. That is the honest reading of the
             absence on THIS surface: the drawer is mounted over an app the viewer is currently
             running, so it unambiguously has access — "you granted it nothing, here is what it
             did" is true, while the install/consent sentence would imply a relationship that
             is not there. */
          /* 🔴 `ScopeConsentList`, NOT A BARE PERMISSION LIST — the per-scope revoke control,
             the "you last removed a permission on <date>" line and the failure notice all live
             inside it, and `src/pages/apps/activity.tsx` renders the SAME component with the same
             single `grant` object. That shared mount is the mechanism, not a convention: this
             drawer and that page have already had three separate one-sided corrections (the
             empty-scope label, the budget-control comment, the query-error branch), and a revoke
             control offered on one surface but not the other is a far worse divergence than a
             stale sentence. `emptyLabel` stays the caller's because the honest sentence for "no
             scopes" really does differ here — see the block immediately above. */
          <ScopeConsentList
            grant={grant}
            emptyLabel={scopeGrantEmptyScopeLabel(grant?.origin ?? 'activity')}
          />
        )}
      </Stack>

      <Divider />

      <Stack gap="xs">
        <Text fw={600} size="sm">
          Recent activity
        </Text>
        {!isAuthed ? (
          <Text size="xs" c="dimmed" fs="italic">
            Sign in to see this app&apos;s recent activity on your account.
          </Text>
        ) : (
          // Only rendered in the authed branch, so enabled defaults to true.
          <AppActivityPanel appBlockId={appBlockId} />
        )}
      </Stack>
    </Stack>
  );
}
// CONTROL C3: touched to exercise the colocated-browser guard's cap.
