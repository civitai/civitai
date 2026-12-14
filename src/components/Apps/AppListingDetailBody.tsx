import {
  Accordion,
  ActionIcon,
  Alert,
  Anchor,
  Avatar,
  Badge,
  Box,
  Button,
  Card,
  Divider,
  Group,
  Image,
  SimpleGrid,
  Stack,
  Text,
  ThemeIcon,
  Title,
  UnstyledButton,
} from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import {
  IconApps,
  IconArrowLeft,
  IconBrandGithub,
  IconBug,
  IconCategory,
  IconClock,
  IconCode,
  IconDownload,
  IconEyeOff,
  IconFlask,
  IconInfoCircle,
  IconPlayerPlay,
  IconPlugConnected,
  IconShield,
  IconShieldCheck,
  IconThumbUp,
} from '@tabler/icons-react';
import type { Icon } from '@tabler/icons-react';
import { useDisclosure } from '@mantine/hooks';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { useCallback, useState } from 'react';
import { getEdgeUrl } from '~/client-utils/cf-images-utils';
import {
  appInitial,
  listingPlaceholderGradient,
} from '~/shared/constants/app-listing-placeholder.constants';
import { APPS_STORE_HREF } from '~/shared/constants/apps-routes.constants';
import { ACTION_GLYPH_ICONS, detailActionGlyph } from '~/components/Apps/appListingActionGlyph';
import { BlockScopeList } from '~/components/Apps/BlockScopeList';
import {
  ListingCoverVideo,
  showsCoverVideo,
  useListingCoverMotion,
} from '~/components/Apps/ListingCoverMedia';
import { ListingPermissionsDisclosure } from '~/components/Apps/ListingPermissionsDisclosure';
import { blockScopePermissions } from '~/components/Apps/listingPermissions';
import {
  buildListingDetailRows,
  type ListingDetailRow,
} from '~/components/Apps/appListingDetailRows';
import { appsStoreCategoryHref } from '~/components/Apps/appsStoreQueryParams';
import { LISTING_REVIEWS_ANCHOR_ID } from '~/components/Apps/listingKindLabels';
import { buildListingStatChips, type ListingStatChip } from '~/components/Apps/appListingStatChips';
import {
  type DetailActionMode,
  getDetailPrimaryAction,
  shouldShowConnectCapability,
  shouldShowOffsiteDisclosure,
} from '~/components/Apps/appListingDetailView';
import { AppListingActionsMenu } from '~/components/Apps/AppListingActionsMenu';
import { AppListingOfficialBadge } from '~/components/Apps/AppListingOfficialBadge';
import { toRecentAppFromListing } from '~/components/Apps/recentAppsRail';
import { recordRecentlyOpenedApp } from '~/components/Apps/recentlyOpenedAppsStore';
import { useAppStoreDetailView, useTrackAppStoreAction } from '~/components/Apps/appStoreTelemetry';
import {
  APP_VISIT_LINK_REL,
  appVisitHref,
  withAppSurface,
} from '~/shared/utils/app-store-telemetry';
import { AppListingScreenshotViewer } from '~/components/Apps/AppListingScreenshotViewer';
import {
  NO_BROKEN_SCREENSHOTS,
  withBrokenIndex,
  type BrokenScreenshotIndexes,
} from '~/components/Apps/appListingScreenshotNav';
import { RelatedListings, useRelatedRail } from '~/components/Apps/RelatedListings';
import { DeveloperTrackRecord } from '~/components/Apps/DeveloperTrackRecord';
import {
  RELATED_RAIL_NEUTRAL_HEADING,
  relatedRailFirstHeading,
} from '~/components/Apps/related-listings';
import { TruncatedText } from '~/components/Apps/AppListingTruncate';
import { ListingCollaboratorByline } from '~/components/Apps/ListingCollaboratorByline';
import { visibilityBadgeFor } from '~/components/Apps/listingVisibilityCopy';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { AppListingComments } from '~/components/Apps/AppListingComments';
import { AppListingDescription } from '~/components/Apps/AppListingDescription';
import { ConnectScopesDisclosure } from '~/components/Apps/ConnectScopesDisclosure';
import { AppListingReviews } from '~/components/Apps/AppListingReviews';
import {
  ReviewListingModal,
  ReviewListingTrigger,
  useCanReviewListing,
} from '~/components/Apps/ReviewListingButton';
import { CATEGORY_ICONS, FALLBACK_CATEGORY_ICON } from '~/components/Apps/marketplaceCategoryIcons';
import { ContainerGrid2 } from '~/components/ContainerGrid/ContainerGrid';
import { ContentClamp } from '~/components/ContentClamp/ContentClamp';
import { SmartCreatorCard } from '~/components/CreatorCard/CreatorCard';
import { ListingForkAttribution } from '~/components/Apps/ListingForkAttribution';
import { ListingForksSection } from '~/components/Apps/ListingForksSection';
import { ListingReleaseNotesSection } from '~/components/Apps/ListingReleaseNotesSection';
import { ListingForkButton } from '~/components/Apps/ForkAppAction';
import { WorkOnAppButton, useWorkGate, useWorkTarget } from '~/components/Apps/WorkOnAppAction';
import { IconBadge } from '~/components/IconBadge/IconBadge';
import { StatHoverCard } from '~/components/Stats/StatHoverCard';
import {
  isMarketplaceCategory,
  marketplaceCategoryLabel,
} from '~/server/services/blocks/marketplace-categories.constants';
import { formatDate } from '~/utils/date-helpers';
import detailClasses from '~/components/Model/ModelVersions/ModelVersionDetails.module.scss';
import galleryClasses from '~/components/Apps/AppListingDetailBody.module.scss';
import type {
  ListingDetail,
  ListingGalleryScreenshot,
} from '~/server/schema/blocks/app-listing-read.schema';

/**
 * App Store Listings (W13) — the unified listing DETAIL body (over BOTH kinds).
 *
 * Renders one `ListingDetail` (from `appListings.getAppDetail`) in the MODEL DETAIL
 * PAGE's layout, deliberately: a full-bleed hero, then a header block (icon + name +
 * tagline + collaborator byline + interactive stat chips + a `⋮` overflow menu + an
 * `Updated: <date> │ <category>` meta line), then a two-column `ContainerGrid2` — main
 * content left (`About` under a `ContentClamp`, THEN screenshots), a stack of `Card
 * withBorder` rails right (the primary action, the `SmartCreatorCard`, a "Details"
 * accordion) — then the full-width discovery rail, reviews and discussion.
 *
 * 🔴 THE LAYOUT IS A PORT, NOT AN INVENTION. The grid spans (`{base:12, sm:7, md:8}`
 * / `{base:12, sm:5, md:4}` with `order={{sm:…}}`), the `Card.Section withBorder
 * inheritPadding` rail headers, the `.detailsPanel`/`.detailRow`/`.detailLabel`
 * classes (imported from `ModelVersionDetails.module.scss` rather than re-declared),
 * the `IconBadge` + `StatHoverCard` stat chips, the `Updated:` + `Divider` + category
 * `Badge` meta line and the `Title order={2}` discussion heading all come from
 * `src/pages/models/[id]/[[...slug]].tsx` + `ModelVersionDetails.tsx`. Keep them in
 * step with those files; where this page differs it is because a listing has no
 * equivalent (there are NO TAGS on a listing — do not invent a tag row).
 *
 * The page container widened with it: `/apps/store-preview/[slug]` moved from
 * `APPS_READABLE_PAGE_WIDTH` (1100, a single readable column) to
 * `APPS_TWO_COLUMN_DETAIL_PAGE_WIDTH` (1320 = Mantine `xl`, the model page's own
 * container). See `appsPageWidths.ts` for why that is a fourth width class.
 *
 * DARK / parallel-run: rendered by the mod-only `/apps/store-preview/<slug>` surface
 * AND, in read-only `preview` mode (see props), by the moderator listing-media review
 * as a store preview of an unapproved shadow listing.
 *
 * 🔴 This body is the DESTINATION of the retired `/apps/[appBlockId]` route (#3493
 * redirects it here for any app with an approved listing), so nothing in this file may
 * link back to `/apps/<appBlockId>` — that is a redirect loop onto the page the viewer
 * is already reading. See `getDetailPrimaryAction`'s model-slot branch. Pinned as a
 * source gate in `__tests__/appListingDetailView.test.ts`. `AppDetailsModal` + the
 * default `/apps` grid are byte-unchanged by this change.
 *
 * ⚠️ KNOWN GAP (tracked by #3493, deliberately NOT closed here): this body has no
 * INSTALL surface, so a model-slot app — one that installs into a slot rather than
 * opening a page — has nowhere on the store detail to install from. Vacuous today
 * (every approved on-site listing declares a page).
 *
 * 🔴 THERE IS NO IN-PAGE LIVE PREVIEW HERE, AND ONE MUST NOT BE RE-ADDED AS A BARE
 * `<iframe src={liveUrl}>`. This body used to mount exactly that (inherited verbatim
 * from the retired `/apps/[appBlockId]` page, whose own docstring already named the
 * defect). A block at `<slug>.civit.ai` does not boot from its URL alone — it waits
 * for a host to post `BLOCK_INIT` over the block bridge. Nothing posted it to that
 * frame, so the frame only ever painted the block's pre-init LIGHT-theme shell
 * (`#FEFEFE`) inside a dark listing page. Neither escape hatch fires from inside a
 * frame either: the build-recipe edge redirect keys on `Sec-Fetch-Dest: document` (an
 * iframe sends `iframe`) and the SDK `<BlockGate>` landing keys on
 * `window.self === window.top` (false in a frame). A future preview here needs a real
 * host bridge — the moderator review surface (`ReviewBlockPreviewHost`) is the working
 * reference — not another raw frame. To run an on-site app from this page the viewer
 * takes the kind-aware primary action (`getDetailPrimaryAction`): today that is `Open`
 * → `/apps/run/<slug>` for every viewer who can reach this page — see the flag note on
 * `appListingDetailView`. The hero banner is a SECOND affordance for that same action
 * and nothing more: a plain `<a href>` to the identical route (see `HeroCover`). It is
 * not, and must not become, an embedded runtime.
 *
 * Structurally pinned in the node `unit` project
 * (`__tests__/appListingDetailView.test.ts`, "no raw `<iframe>` may return"), as well as in
 * the browser `component` suite (`Component tests` in CI).
 *
 * XSS / encoding discipline (mirrors P2b): external hrefs are https-guarded in the
 * pure view-model (`safeExternalHref`) + rendered with rel="noopener noreferrer"
 * target="_blank"; the markdown description goes through the shared
 * `AppListingDescription` → `CustomMarkdown` (react-markdown, no
 * `dangerouslySetInnerHTML`), which also states the element allowlist — `img` is
 * NOT in it, so a description cannot embed a remote image. 🔴 `ContentClamp` wraps
 * that markdown
 * — it does NOT replace it. Do not swap in `RenderHtml` to get a nicer clamp: the
 * markdown path is the XSS posture, not a formatting preference.
 *
 * Reuse tradeoff still live (flagged in the PR, consistent with P2b):
 *   - Cover: `AspectRatioImageCard` (cosmetic frames / per-image blur) needs a full
 *     `Image` object; the allowlist DTO projects only a `coverUrl` string, so we render
 *     a plain cover with the category-glyph placeholder fallback (same as the card).
 *     Feeding it would be a P2a schema addition.
 *
 * (The creator tradeoff that used to sit here — "`UserAvatarSimple` wants a rich
 * `ProfileImage` + cosmetics object, so we render a lightweight chip" — is GONE, and
 * so is the chip. `CreatorCardSimple` needs only `{ id }` and fetches the rest itself
 * through the PUBLIC `user.getCreator` procedure, which this anon-reachable page may
 * call; the DTO has always carried `creator.id`.)
 */

function categoryIcon(category: string): Icon {
  return isMarketplaceCategory(category) ? CATEGORY_ICONS[category] : FALLBACK_CATEGORY_ICON;
}

const COVER_HEIGHT = { base: 220, sm: 340 };

/**
 * Hero cover — the listing cover (`coverUrl`, already a CDN URL). Falls back to a
 * category-glyph placeholder over the listing's DETERMINISTIC PER-APP seeded
 * gradient (shared with the server-generated cover SVG — see
 * `~/shared/constants/app-listing-placeholder.constants`) when absent OR the
 * image 404s (a coverUrl derived from a first-screenshot fallback can dangle) —
 * never a broken `<img>`. The art itself is decorative (aria-hidden placeholder).
 *
 * CLICK-TO-LAUNCH (`launchHref`): when the caller supplies a launch target the
 * WHOLE banner becomes a real anchor to it — the same destination as the primary
 * `Open` CTA. It wraps BOTH branches: a listing with no cover art gets the
 * affordance over its seeded-gradient placeholder exactly like one with a cover,
 * because "has no art yet" is not a reason to lose the way in. The caller
 * decides WHEN there is a target (see `heroLaunchHref` in the body) — this
 * component only decides how it renders.
 *
 * 🔴 It is an `<a href>`, never a `<div onClick>`. The banner has to be
 * tab-reachable, Enter-activatable and middle-/modifier-clickable like any other
 * link, and it has to expose an accessible NAME — which neither branch can
 * supply on its own: the cover `alt` describes the PICTURE ("<app> cover image")
 * and the placeholder is `aria-hidden` with no text at all. Hence the explicit
 * `aria-label`, worded to match the CTA it mirrors. Nothing inside the banner is
 * interactive, so this nests no controls.
 *
 * 🔴 NO recents side effect here, DELIBERATELY — verified against the CTA rather
 * than assumed. `/apps/run/<slug>` records the open itself, in a mount effect
 * (`recordRecentlyOpenedApp` in the run page), which is exactly why the `open`
 * branch of `PrimaryAction` carries no `onClick` either; only the off-site
 * `visit` branch records, because following that link leaves the SPA and nothing
 * downstream could. An `onClick` here would therefore write the entry TWICE per
 * launch — once from the listing DTO, once from the run page — and silently
 * diverge the banner from the button it is meant to mirror. Pinned, against a
 * positive control, in `AppListingDetailBody.browser.test.tsx`.
 */
/** Exported for its component test (the motion gating); the page renders it inside `AppListingDetailBody`. */
export function HeroCover({
  coverUrl,
  coverVideoUrl = null,
  category,
  name,
  slug,
  launchHref = null,
}: {
  coverUrl: string | null;
  /** A video cover's playable rendition; `coverUrl` is then its still. */
  coverVideoUrl?: string | null;
  category: string | null;
  name: string;
  slug: string;
  /** Internal launch target; `null` → the banner stays decorative + inert. */
  launchHref?: string | null;
}) {
  const [broken, setBroken] = useState(false);
  // The app's own page loops a video cover, muted — unless the viewer turned autoplay off or
  // prefers reduced motion, in which case it is its still, exactly like an image cover.
  const motion = useListingCoverMotion();
  const PlaceholderIcon = category ? categoryIcon(category) : IconApps;
  // The app's own page loops its cover, so it is armed from the start.
  const art = showsCoverVideo({ coverUrl, coverVideoUrl, broken, motion, armed: true }) ? (
    <Box
      h={COVER_HEIGHT}
      style={{
        position: 'relative',
        overflow: 'hidden',
        borderRadius: 'var(--mantine-radius-md)',
      }}
    >
      <ListingCoverVideo
        videoUrl={coverVideoUrl as string}
        posterUrl={coverUrl}
        active
        testId="apps-listing-hero-cover-video"
      />
    </Box>
  ) : coverUrl && !broken ? (
    <Image
      src={coverUrl}
      alt={`${name} cover image`}
      h={COVER_HEIGHT}
      fit="cover"
      radius="md"
      onError={() => setBroken(true)}
    />
  ) : (
    // Per-app SEEDED gradient — same seed/stops as the generated cover SVG and
    // the store card, so one listing reads as one identity across every surface.
    <Box
      aria-hidden
      h={COVER_HEIGHT}
      className="flex items-center justify-center"
      data-listing-cover-placeholder=""
      style={{
        borderRadius: 'var(--mantine-radius-md)',
        background: listingPlaceholderGradient({ slug, category, surface: 'cover' }),
      }}
    >
      <PlaceholderIcon size={72} className="opacity-60" />
    </Box>
  );

  if (!launchHref) return art;

  return (
    <Anchor
      component={Link}
      href={launchHref}
      aria-label={`Open ${name}`}
      data-testid="apps-listing-hero-launch"
      underline="never"
      // 🔴 `c="inherit"` is load-bearing, not cosmetic. Mantine's Anchor root sets
      // `color: var(--mantine-color-anchor)` (blue-4 `#4DABF7` in dark scheme), and
      // Tabler icons stroke with `currentColor` — so without this the no-cover
      // placeholder's 72px category glyph turns link-blue instead of staying the
      // page's grey `--mantine-color-text`. The cover-IMAGE branch is unaffected
      // (an `<img>` ignores `color`), which is exactly why this is easy to miss:
      // it only shows on listings with no cover. `CreatorChip` in AppListingCard
      // carries `c="dimmed"` for the same reason.
      // Not covered by the component suite — it loads no CSS (vitest.config.mts
      // registers only the process shim and component-setup), so every visual
      // claim here is reasoning, not measurement.
      c="inherit"
      // Minimal, card-idiom affordance: pointer + a small hover dim + the
      // site's `focus-visible:ring` pattern, so the banner reads as pressable
      // without becoming a redesign. `focus:outline-none` is paired with a ring
      // (never bare), so keyboard focus stays VISIBLE.
      className="block transition-opacity hover:opacity-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-5"
      // 🔴 Mantine's `md` radius (8px), not Tailwind's `rounded-md` (6px) — the
      // inner cover `<Image radius="md">` and the placeholder Box both use the
      // Mantine token, and mixing the two `md`s leaves a visible corner seam.
      style={{ display: 'block', borderRadius: 'var(--mantine-radius-md)', overflow: 'hidden' }}
    >
      {art}
    </Anchor>
  );
}

/**
 * Header STAT CHIPS — the model page's `IconBadge` + `StatHoverCard` row, over the two
 * public aggregates a listing shows: recommendations and plays.
 *
 * 🔴 Each chip carries `data-listing-stat="<key>"` AND an `aria-label`. The attribute
 * is what the a11y test asserts on: a chip's visible text is a bare number, which any
 * other feature on the page could also spell, so a text-shaped assertion would not be
 * about these elements at all. The label is the accessible NAME the number alone
 * cannot supply.
 *
 * 🔴 OMITTED ENTIRELY IN `preview` — see the posture note on the body. Both numbers are
 * review/usage aggregates that a shadow listing structurally does not have. That
 * omission is DECIDED IN `buildListingStatChips`, not here: this component renders
 * whatever list it is given and renders nothing for an empty one, so the posture RULE
 * is covered by the blocking node project.
 *
 * 🔴 THE WIRING IS NOT — do not read the line above as licence to skip the browser
 * tier. That this component hands the view-model the REAL `preview` value, rather than
 * a literal or an inverted one, is pinned ONLY in `AppListingDetailBody.browser.test.tsx`,
 * which runs in CI as `Component tests`. Mutating the
 * call site to `{ preview: false }` leaves the whole node suite green. Rule and wiring are
 * separate claims; only the first one is gated.
 *
 * 🔴 The hover MESSAGE is likewise decided there and passed through UNCONDITIONALLY.
 * `StatHoverCard` renders `message` INSTEAD of `value`, so a ternary that supplied the
 * message only when there were no reviews made the percentage unreachable on every
 * listing that had one. Do not reintroduce a condition here — see that module's header.
 */
function StatChips({ detail, preview }: { detail: ListingDetail; preview: boolean }) {
  const chips = buildListingStatChips(detail, { preview });
  if (chips.length === 0) return null;

  const glyph: Record<ListingStatChip['key'], ReactNode> = {
    recommend: <IconThumbUp size={18} />,
    plays: <IconPlayerPlay size={18} />,
    installs: <IconDownload size={18} />,
  };

  return (
    <Group gap={4} wrap="wrap">
      {chips.map((chip) => (
        <StatHoverCard key={chip.key} label={chip.label} value={chip.value} message={chip.message}>
          <div>
            <IconBadge
              radius="sm"
              size="lg"
              icon={glyph[chip.key]}
              data-listing-stat={chip.key}
              aria-label={chip.ariaLabel}
            >
              <Text size="sm">{chip.value.toLocaleString()}</Text>
            </IconBadge>
          </div>
        </StatHoverCard>
      ))}
    </Group>
  );
}

/**
 * "by {creator}" chip — the public creator projection ({id,username,image}).
 *
 * 🔴 RETAINED ONLY FOR THE `preview` POSTURE. The live page shows the creator in the
 * right rail's `SmartCreatorCard`; the moderator review preview omits that rail (it is
 * a live tRPC surface over a user who is not the subject of the review), so the shadow
 * preview would otherwise lose the submitter's identity entirely. One chip, one place.
 */
function CreatorChip({ creator }: { creator: ListingDetail['creator'] }) {
  if (!creator || !creator.username) return null;
  const avatarSrc = creator.image
    ? getEdgeUrl(creator.image, { width: 64, optimized: true })
    : undefined;
  return (
    <Anchor
      component={Link}
      href={`/user/${encodeURIComponent(creator.username)}`}
      underline="hover"
      c="dimmed"
    >
      <Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
        <Avatar src={avatarSrc} alt="" radius="xl" size={24} style={{ flexShrink: 0 }}>
          {creator.username.charAt(0).toUpperCase()}
        </Avatar>
        {/* Tuned to fit; Tooltip reveals a long username only when it still clips. */}
        <TruncatedText
          size="sm"
          c="dimmed"
          lineClamp={1}
          tooltipLabel={creator.username}
          style={{ minWidth: 0 }}
        >
          {`by ${creator.username}`}
        </TruncatedText>
      </Group>
    </Anchor>
  );
}

/**
 * One screenshot tile — a BUTTON that opens the full-size viewer, and the reporter
 * of a dangling Image ref. Plain `<img>` (mirrors AppDetailsModal / the live
 * detail): the URL is a CDN edge URL, not a configured Next/Image domain.
 *
 * 🔴 THE `broken` STATE MOVED UP TO THE GALLERY, DELIBERATELY. It used to be this
 * component's own `useState`, and hiding itself was all it ever did with it — which
 * was enough while nothing else needed to know. It is not enough now: the viewer
 * navigates over the same list, so a shot the GRID has already given up on must be
 * one the VIEWER skips too, and one component's private state cannot say that. The
 * rendered result is unchanged — the tile still disappears on a load error — but the
 * decision is made once, by the owner of the list, instead of twice.
 *
 * 🔴 IT IS A REAL `<button>` (`UnstyledButton`), NOT an `<img onClick>`. The tile has
 * to be tab-reachable and Enter/Space-activatable, and the accessible name has to
 * come from somewhere: it is COMPUTED FROM THE CONTENT rather than pinned with an
 * `aria-label`, so the name always contains the caption the viewer can see — a bare
 * `aria-label="View screenshot"` would strip it and break WCAG 2.5.3 label-in-name.
 * The button sits INSIDE the `Card` rather than replacing it so the grid's children
 * stay one element per tile, which is what the gallery's fill rule
 * (`:last-child:nth-child(odd)`) matches on.
 *
 * 🔴 …AND THE IMAGE IS `alt=""` WHEN THERE IS A CAPTION, because the caption is
 * rendered as TEXT inside the same button. Both contribute to the computed name, so
 * naming the image with the caption too made the control announce "Shot three Shot
 * three" — measured, and the reason `getByRole('button', { name: 'Shot three' })`
 * matched nothing at all. An `alt=""` image beside its own visible caption is the
 * standard pairing. The descriptive fallback stays for a captionless shot, where
 * nothing else names the tile.
 */
/** Tall screenshots would otherwise run the tile as tall as the image; the viewer shows them full size. */
const SCREENSHOT_MAX_HEIGHT_PX = 360;

function ScreenshotTile({
  shot,
  name,
  index,
  onOpen,
  onBroken,
  autoFocus,
}: {
  shot: ListingGalleryScreenshot;
  name: string;
  /** Index into the gallery's URL-filtered list — the viewer's index space. */
  index: number;
  onOpen: () => void;
  onBroken: () => void;
  /** Marks this tile as where a re-armed ancestor focus trap should land. */
  autoFocus: boolean;
}) {
  return (
    <Card withBorder padding={0} radius="md" style={{ overflow: 'hidden' }}>
      <UnstyledButton
        onClick={onOpen}
        data-testid="apps-listing-screenshot-tile"
        // The index this tile represents, as a DOM fact. A test that clicks "the
        // third tile" and asserts the viewer opened on shot 3 is otherwise asserting
        // against its own fixture order rather than against the wiring.
        data-screenshot-index={index}
        // 🔴 MANTINE'S OWN RE-FOCUS TARGET, and the only thing that survives a
        // nested close. When the screenshot viewer closes inside the moderator
        // review modal, the review modal's `trapFocus` flips back on, and
        // `useFocusTrap`'s effect then calls `focusNode` UNCONDITIONALLY on a
        // `setTimeout` — it does not check whether focus is already somewhere
        // sensible. `focusNode` prefers `[data-autofocus]` over the first tabbable,
        // so marking the tile the viewer was opened from is what makes that
        // re-focus land on the tile instead of the review modal's close button.
        // Any synchronous restore loses this race by construction: the trap's
        // timeout is scheduled from an ANCESTOR effect, which React runs after
        // ours.
        data-autofocus={autoFocus ? '' : undefined}
        // Paired with a ring, never a bare `outline: none` — keyboard focus has to
        // stay visible on a tile whose whole job is to be activated by keyboard.
        className="focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-5"
        style={{ display: 'block', width: '100%', textAlign: 'left' }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={shot.url}
          alt={shot.caption ? '' : `${name} screenshot ${index + 1}`}
          loading="lazy"
          onError={onBroken}
          style={{
            width: '100%',
            height: 'auto',
            maxHeight: SCREENSHOT_MAX_HEIGHT_PX,
            objectFit: 'contain',
            display: 'block',
          }}
        />
        {shot.caption && (
          <Text size="xs" c="dimmed" p="xs" lineClamp={2}>
            {shot.caption}
          </Text>
        )}
      </UnstyledButton>
    </Card>
  );
}

/**
 * Screenshot gallery — reuses AppDetailsModal's SimpleGrid pattern. Empty/broken
 * URLs are skipped; the whole section is hidden when nothing remains. Each tile
 * opens the full-size `AppListingScreenshotViewer` (prev/next, arrow keys, Esc,
 * caption, `3 / 7` indicator).
 *
 * 🔴 THIS COMPONENT OWNS THE INDEX SPACE THAT BOTH SURFACES READ, and that is the
 * whole reason the viewer is mounted HERE rather than fired at the app-wide
 * `dialogStore`. `shots` (the URL-filtered list) and `broken` (the indices whose
 * image 404'd) are single copies shared by the grid and the viewer, so the tile at
 * `shots` index *i* opens the viewer at *i* with nothing in between to be off by
 * one about. A viewer holding its own snapshot of either would diverge silently —
 * see the rejected-alternatives ledger in `AppListingScreenshotViewer`'s header,
 * and the seam gate in `__tests__/appListingScreenshotViewerWiring.test.ts`.
 *
 * 🔴 THE VIEWER IS **NOT** OMITTED IN `preview`, deliberately, and that is a
 * decision against the grain of the posture ledger on this file's props. The
 * ledger's rule is "omit every LIVE / interactive / AGGREGATE surface"; a lightbox
 * is none of those — it queries nothing, writes nothing and acts on nothing. A
 * moderator reviewing a shadow listing's MEDIA is precisely the reader who most
 * needs to see a screenshot at full size, so keeping it serves the posture rather
 * than bending it. The gallery itself was already on the KEPT side of that ledger.
 *
 * 🔴 THE GRID IS STILL TWO TRACKS; WHAT CHANGED IS WHAT AN UNPAIRED TILE DOES.
 * A fixed `cols={{ base: 1, sm: 2 }}` gave a single-screenshot listing HALF the
 * main column and dead space beside it, and did the same to the trailing tile of
 * any odd count. `galleryClasses.gallery` adds one rule — a tile that is both the
 * LAST child and at an ODD position spans `1 / -1` — so the gallery uses the width
 * it actually has. See the stylesheet's header for why it is written as a
 * structural CSS selector rather than a count-aware `cols` value: `ScreenshotTile`
 * is DROPPED on a load error — it reports upward and the gallery filters it out —
 * so the rendered tile count is discovered after render and any number computed
 * from `shots.length` here would be wrong for exactly the listings with broken art.
 * (It used to hide ITSELF, from its own `useState`; the DOM result is identical,
 * but the decision moved to the gallery so the viewer skips the same shots.)
 *
 * 🔴 Do not "simplify" this to `cols={shots.length === 1 ? 1 : 2}`. That reads as
 * the same fix and is not: it fires on the ARRAY, so a 2-shot listing whose first
 * image 404s still renders its surviving tile at half width, and it does nothing
 * at all for the odd-trailing case. Measured, both cases, in
 * `AppListingDetailBody.gallery.browser.test.tsx`.
 */
function ScreenshotGallery({
  screenshots,
  name,
}: {
  screenshots: ListingGalleryScreenshot[];
  name: string;
}) {
  const shots = screenshots.filter((s) => !!s.url);

  // 🔴 THE ONE INDEX SPACE, AND THE ONE PLACE THAT KNOWS WHICH SHOTS ARE REAL.
  // Both pieces of state are indices into `shots` — the URL-filtered list above —
  // never into the raw `screenshots` prop, and the tile at `shots` index *i* opens
  // the viewer at *i* with no mapping in between. That is the whole defence against
  // the off-by-one this feature invites: there is no second numbering to disagree
  // with the first. `broken` lives here rather than in the tile because the viewer
  // has to skip the same shots the grid has dropped (see `ScreenshotTile`).
  const [broken, setBroken] = useState<BrokenScreenshotIndexes>(NO_BROKEN_SCREENSHOTS);
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  // The tile the viewer was LAST opened from. Distinct from `openIndex` because it
  // has to outlive the close — the ancestor focus trap re-focuses on a timeout, by
  // which point `openIndex` is already null. See `ScreenshotTile`'s `data-autofocus`.
  //
  // 🔴 KEYING THIS ON `openIndex` INSTEAD DOES NOT MERELY MISS THE RESTORE — IT WEDGES
  // THE PAGE. Measured: with `data-autofocus` on the tile that is currently OPEN, a
  // nested viewer pegs the browser (a mutation run producing no output at all in five
  // minutes, reproduced standalone). The marker must name a tile that is BEHIND a
  // closed viewer, never one behind an open one.
  const [lastOpenedIndex, setLastOpenedIndex] = useState<number | null>(null);
  const markBroken = useCallback(
    (index: number) => setBroken((prev) => withBrokenIndex(prev, index)),
    []
  );

  // 🔴 BOTH PIECES OF STATE ARE POSITIONS IN `shots`, SO A DIFFERENT `shots` MAKES
  // THEM LIES. If the array changes under a mounted gallery — a `getAppDetail`
  // invalidate, or the review preview swapping its local
  // `buildListingDetailPreview(request)` for `previewQuery.data.detail`
  // (`OffsiteReviewQueue`) — then "index 2 is broken" is a fact about screenshots that
  // are no longer there, and it hides the WRONG tile in the new set. The viewer's
  // rescue effect covers the open VIEWER; nothing covered the GRID.
  //
  // Keyed on the URL LIST rather than the array's identity, deliberately: `screenshots`
  // is a fresh array on every refetch even when the content is identical, and resetting
  // then would make already-failed tiles flash back in and re-request on every poll.
  // The URLs are what the indices mean, so they are what has to change.
  //
  // Written as a render-phase adjustment (React's documented "adjusting state when a
  // prop changes") rather than an effect, so the stale set is never rendered even once.
  const urls = shots.map((s) => s.url).join('\n');
  const [seenUrls, setSeenUrls] = useState(urls);
  if (seenUrls !== urls) {
    setSeenUrls(urls);
    setBroken(NO_BROKEN_SCREENSHOTS);
    setOpenIndex(null);
    setLastOpenedIndex(null);
  }

  if (shots.length === 0) return null;

  // Rendered from the SAME array the viewer reads, minus what has failed to load, so
  // a tile's `index` prop is its viewer index even after earlier tiles have dropped
  // out. Mapping over the filtered-but-not-renumbered pairs is what keeps that true:
  // renumbering here would silently shift every `alt` and every open target.
  const visible = shots
    .map((shot, index) => ({ shot, index }))
    .filter(({ index }) => !broken.has(index));

  return (
    <Stack gap="xs">
      <Title order={4}>Screenshots</Title>
      <SimpleGrid
        cols={{ base: 1, sm: 2 }}
        spacing="md"
        className={galleryClasses.gallery}
        data-testid="apps-listing-screenshot-grid"
      >
        {visible.map(({ shot, index }) => (
          <ScreenshotTile
            key={`${shot.url}-${index}`}
            shot={shot}
            name={name}
            index={index}
            autoFocus={lastOpenedIndex === index}
            onOpen={() => {
              setOpenIndex(index);
              setLastOpenedIndex(index);
            }}
            onBroken={() => markBroken(index)}
          />
        ))}
      </SimpleGrid>
      <AppListingScreenshotViewer
        shots={shots}
        name={name}
        broken={broken}
        index={openIndex}
        onIndexChange={setOpenIndex}
        onBroken={markBroken}
        onClose={() => setOpenIndex(null)}
      />
    </Stack>
  );
}

/** Kind-aware primary action button + (for info/connect stubs) an inline note. */
function PrimaryAction({
  detail,
  canOpenPage,
  visitRedirectHref,
}: {
  detail: ListingDetail;
  canOpenPage: boolean;
  /**
   * For an OFF-SITE listing, the `/apps/go` visit redirect its Visit CTA goes through (records
   * the visit, then 302s to the listing's STORED URL); null otherwise. Decided by the caller so
   * this renderer keeps routing on `action` alone (see `appListingDetailView.test.ts`).
   */
  visitRedirectHref: string | null;
}) {
  const action = getDetailPrimaryAction(detail, { canOpenPage });
  // The recents store is ACCOUNT-scoped (#4048): every write carries the id of
  // the viewer who made it, so a later account in the same browser profile does
  // not inherit this one's history. Read here rather than passed down as a prop
  // — this is the component that owns the recording click.
  const recentsOwnerId = useCurrentUser()?.id ?? null;

  // 🔴 Resolve the glyph INSIDE each branch, from the mode that branch has
  // already established — never once up front from `action.mode`. `href` is
  // optional on `DetailPrimaryAction`, so an `open`/`visit` action without one
  // falls through to the informational return at the bottom; a single hoisted
  // lookup would paint a launch icon there. Not reachable from today's
  // `getDetailPrimaryAction`, which is exactly why it is worth making
  // structurally impossible rather than relying on that staying true.
  //
  // `open` (in-site nav to /apps/run/<slug>, no target) and `visit` (external
  // new tab) used to share `IconExternalLink`, which left the CTA carrying no
  // on-site/off-site signal at all — the signal #3391 removed the kind badges on
  // the grounds that the CTA already carried. Mapping pinned in
  // `__tests__/appListingActionGlyph.test.ts`.
  const glyphFor = (mode: DetailActionMode) => ACTION_GLYPH_ICONS[detailActionGlyph(mode)];

  // Acquisition telemetry: every followed primary CTA is a `cta_click`; the launch / visit it
  // leads to is recorded server-side with surface `detail` (the run route's `App_Open`, the
  // `/apps/go` redirect's `App_Visit`). This component is rendered only outside `preview`.
  const trackStoreAction = useTrackAppStoreAction();
  const onCtaClick = () => trackStoreAction('cta_click', detail.id, { surface: 'detail' });

  if (action.mode === 'open' && action.href) {
    const GlyphIcon = glyphFor('open');
    return (
      <Button
        component={Link}
        href={withAppSurface(action.href, 'detail')}
        onClick={onCtaClick}
        leftSection={<GlyphIcon size={16} />}
        fullWidth
      >
        {action.label}
      </Button>
    );
  }

  if (action.mode === 'visit' && action.href) {
    const GlyphIcon = glyphFor('visit');
    // The on-site "Open live" escape hatch is a Civitai-hosted origin, not an off-site visit, so
    // it has no redirect and keeps its direct link.
    const visitHref = visitRedirectHref ?? action.href;
    return (
      <Stack gap={4}>
        <Button
          component="a"
          href={visitHref}
          target="_blank"
          rel={visitRedirectHref ? APP_VISIT_LINK_REL : 'noopener noreferrer'}
          leftSection={<GlyphIcon size={16} />}
          data-testid="apps-listing-open-live"
          fullWidth
          // Reached by an OFF-SITE listing ("Visit") and by an on-site PAGE app
          // whose viewer can't open the in-host route ("Open live" — the
          // raw-origin escape hatch, see `getDetailPrimaryAction`). Either way,
          // following this link IS the moment the app is opened, and it leaves
          // the SPA — so it is the only chance to record the open. A detail-page
          // VIEW never records.
          onClick={() => {
            recordRecentlyOpenedApp(toRecentAppFromListing(detail), recentsOwnerId);
            onCtaClick();
          }}
        >
          {action.label}
        </Button>
        {action.note && (
          <Text size="xs" c="dimmed">
            {action.note}
          </Text>
        )}
      </Stack>
    );
  }

  // 🔴 THERE IS NO `connect` BRANCH — #4208 removed the disabled "Connect" button
  // and its note promising the flow was coming soon. It promised an
  // action with no flow behind it; an off-site listing with no usable destination
  // now falls through to the informational arm below and reads "Unavailable".
  // `DetailActionMode` no longer has the member, so re-adding a branch here does
  // not type-check. Do not widen the type to make one fit.

  // Informational (`info`) — a note plus, if the action ever carries one, an
  // internal "learn more" link. `getDetailPrimaryAction` produces NO href for
  // `info` today (the only such target was the retired `/apps/[appBlockId]`),
  // so the text-only arm is the live one; the link arm is kept as the type's
  // optional-href contract, NOT as a place to reinstate a circular self-link.
  //
  // 🔴 Hard-coded to the `info` glyph, NOT `action.mode`. This is the fallthrough
  // — an `open`/`visit` action that lost its href lands here, and it must wear
  // the informational icon it is actually rendering, not the launch icon its
  // mode still claims.
  const GlyphIcon = glyphFor('info');
  return (
    <Stack gap={4}>
      {action.href ? (
        <Button
          component={Link}
          href={action.href}
          variant="default"
          leftSection={<GlyphIcon size={16} />}
          fullWidth
        >
          {action.label}
        </Button>
      ) : (
        <Group gap={6} c="dimmed">
          <GlyphIcon size={16} />
          <Text size="sm">{action.label}</Text>
        </Group>
      )}
      {action.note && (
        <Text size="xs" c="dimmed">
          {action.note}
        </Text>
      )}
    </Stack>
  );
}

const RELATED_RAIL_ANCHOR_ID = 'app-listing-related';

/**
 * The "Details" accordion in the right rail — the model page's version-details panel,
 * over the listing's scalars. Rows come from the PURE `buildListingDetailRows`, so the
 * order / omission / preview rules are pinned in the blocking node project rather than
 * here (see `appListingDetailRows.ts`).
 *
 * The `.detailsPanel` / `.detailRow` / `.detailLabel` classes are IMPORTED from
 * `ModelVersionDetails.module.scss`, not copied: two copies of a border colour is
 * exactly how two surfaces stop matching.
 */
/**
 * One leading glyph per Details row, dimmed like the model page's details icons. A
 * `Record` over the row-key union, so a new row key fails to typecheck until it has one.
 */
const DETAIL_ROW_ICONS: Record<ListingDetailRow['key'], Icon> = {
  kind: IconApps,
  category: IconCategory,
  rating: IconShield,
  source: IconCode,
  'actions-run': IconBrandGithub,
  support: IconBug,
  reviews: IconThumbUp,
  plays: IconPlayerPlay,
  installs: IconDownload,
  updated: IconClock,
};

function DetailRowIcon({ rowKey }: { rowKey: ListingDetailRow['key'] }) {
  const RowIcon = DETAIL_ROW_ICONS[rowKey];
  return (
    <RowIcon
      size={16}
      style={{ opacity: 0.5, flexShrink: 0 }}
      aria-hidden
      data-listing-detail-icon={rowKey}
    />
  );
}

function DetailsPanel({ detail, preview }: { detail: ListingDetail; preview: boolean }) {
  const rows = buildListingDetailRows(detail, { preview, formatDate: (iso) => formatDate(iso) });
  return (
    <Accordion
      variant="separated"
      defaultValue="listing-details"
      data-testid="apps-listing-details-accordion"
      styles={(theme) => ({
        content: { padding: 0 },
        label: { padding: 0 },
        item: {
          overflow: 'hidden',
          borderColor: 'light-dark(var(--mantine-color-gray-3), var(--mantine-color-dark-4))',
          boxShadow: theme.shadows.sm,
        },
        control: { padding: theme.spacing.sm, gap: theme.spacing.md },
      })}
    >
      <Accordion.Item value="listing-details">
        <Accordion.Control>Details</Accordion.Control>
        <Accordion.Panel p={0}>
          <Stack gap={0} className={detailClasses.detailsPanel}>
            {rows.map((row) => (
              <div
                key={row.key}
                className={detailClasses.detailRow}
                data-listing-detail-row={row.key}
              >
                <Group gap={6} wrap="nowrap">
                  <DetailRowIcon rowKey={row.key} />
                  <Text className={detailClasses.detailLabel}>{row.label}</Text>
                </Group>
                {row.href ? (
                  // 🔴 `rel="noopener noreferrer"` is NOT optional on a `target="_blank"`
                  // link to a third-party page. Without `noopener` the opened tab holds a
                  // live `window.opener` and can navigate THIS tab to anywhere it likes —
                  // reverse tabnabbing, i.e. swapping the store page behind the user for a
                  // look-alike. The href is already host-allowlisted and normalised
                  // server-side (`validateRepositoryUrl`); this is the second control, and
                  // `appListingDetailRows.ts` documents the contract on `href`.
                  // 🔴 `Anchor`, NOT `Text component="a"` — this is an AFFORDANCE fix,
                  // not a component preference. As a `Text` the value rendered in the
                  // body colour with no underline, so it was visually identical to the
                  // non-link values sitting directly above and below it in the same
                  // rail. Reported by a tester 2026-09-10: "I see that 'Source' is
                  // clickable, but there is no indication." `Anchor` is the repo's
                  // inline-link idiom (used throughout this file and the sibling Apps
                  // components) and carries the link colour; `underline="always"` is
                  // explicit because a colour difference alone is not an accessible
                  // affordance — it fails for a viewer who cannot separate the two hues.
                  <Anchor
                    size="sm"
                    href={row.href}
                    target="_blank"
                    // The row model may widen this (`support`: + `nofollow ugc`, an any-host
                    // author link); it always keeps `noopener noreferrer`.
                    rel={row.rel ?? 'noopener noreferrer'}
                    underline="always"
                    data-listing-detail-link={row.key}
                    style={{ wordBreak: 'break-all' }}
                  >
                    {row.value}
                  </Anchor>
                ) : row.anchorId ? (
                  // SAME-PAGE jump — deliberately NOT `target="_blank"`/`noopener`.
                  // Those belong to `row.href` (an outbound third-party URL) and would
                  // open this page's own reviews section in a new tab. See the two
                  // fields' docstrings in `appListingDetailRows.ts`.
                  // A real fragment link rather than a scroll handler: it works with
                  // the keyboard, with middle-click, before hydration, and it can be
                  // copied.
                  <Anchor
                    size="sm"
                    href={`#${row.anchorId}`}
                    underline="always"
                    c={row.color}
                    tt={row.key === 'reviews' ? 'capitalize' : undefined}
                    data-listing-detail-anchor={row.key}
                  >
                    {row.value}
                  </Anchor>
                ) : row.storeHref ? (
                  // SAME-SITE store link (the category row → `/apps` filtered to it): a
                  // client-side `Link`, no new tab. See `storeHref` in
                  // `appListingDetailRows.ts` for why it is not `href`. Its own data
                  // attribute too: `data-listing-detail-link` means the OUTBOUND link.
                  <Anchor
                    component={Link}
                    size="sm"
                    href={row.storeHref}
                    underline="always"
                    data-listing-detail-store-link={row.key}
                  >
                    {row.value}
                  </Anchor>
                ) : row.pillColor ? (
                  // The content rating as a coloured pill, in the site's browsing-level
                  // colours (`offsiteContentRatingColor`).
                  <Badge
                    size="sm"
                    variant="filled"
                    color={row.pillColor}
                    data-listing-detail-pill={row.key}
                  >
                    {row.value}
                  </Badge>
                ) : (
                  <Text
                    size="sm"
                    c={row.color}
                    tt={row.key === 'reviews' ? 'capitalize' : undefined}
                  >
                    {row.value}
                  </Text>
                )}
              </div>
            ))}
            {/* Not a `data-listing-detail-row`: it is navigation, not a listing fact. */}
            {!preview && <RelatedRailLink detail={detail} />}
          </Stack>
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}

/**
 * The Details panel's jump to the related rail. 🔴 Its text is the rail's FIRST rendered
 * heading, read from the rail's own data (`useRelatedRail` — the same queries, deduped), so
 * it never says "More in <category>" over a rail that leads with "Popular apps". Until the
 * rail has loaded it reads the neutral {@link RELATED_RAIL_NEUTRAL_HEADING}, which cannot be
 * wrong about what it lands on.
 */
function RelatedRailLink({ detail }: { detail: ListingDetail }) {
  const { sections, loading } = useRelatedRail({
    listingId: detail.id,
    category: detail.category,
    creator: detail.creator,
  });
  const heading =
    relatedRailFirstHeading({ category: detail.category, sections, loading }) ??
    RELATED_RAIL_NEUTRAL_HEADING;
  return (
    <div className={detailClasses.detailRow}>
      <Anchor
        size="sm"
        href={`#${RELATED_RAIL_ANCHOR_ID}`}
        underline="always"
        data-testid="apps-listing-details-related-link"
      >
        {`${heading} →`}
      </Anchor>
    </div>
  );
}

export interface AppListingDetailBodyProps {
  detail: ListingDetail;
  /** Whether the viewer can launch an in-host page app (the `appBlocksPages` flag). */
  canOpenPage?: boolean;
  /**
   * READ-ONLY preview posture. When set, render ONLY the presentational parts —
   * hero cover, icon, name, tagline, creator chip, content-rating in the Details
   * rail, screenshot gallery, description markdown — and OMIT every LIVE/interactive
   * or AGGREGATE surface. The full omission ledger, each item a deliberate decision:
   *
   *   - the PERMISSION DISCLOSURE is KEPT, not omitted — a decision on this ledger
   *     rather than an omission that was missed. It renders under a DIFFERENT HEADING
   *     here ("Currently granted permissions", not "This app can…") because the review
   *     modal shows it beside the pending version's REQUESTED scopes, and mislabelling
   *     the currently-approved set is how a moderator under-reads an escalation.
   *     🔴 It DOES render here: the owner-republish re-review produces a
   *     `kind: 'onsite'` request against a LIVE listing with a non-null `appBlockId`.
   *     An intermediate revision of this ledger claimed it rendered nothing — that was
   *     wrong; see the section's own comment for the four writers,
   *   - the comments thread + the recommend reviews list (a shadow listing has no
   *     Thread and no review rows; querying them would 404 / N+1),
   *   - the header STAT CHIPS (recommendations + plays are usage aggregates a
   *     shadow listing structurally does not have — zeros there would read as facts
   *     about the app rather than about the posture),
   *   - the `⋮` overflow MENU and everything in it (owner edit, review, report, and
   *     the moderator section) — every item is a live action on an UN-APPROVED
   *     listing. 🔴 The MODERATOR items are omitted for a second, independent reason
   *     that survives even though this posture's only viewer IS a moderator: in
   *     preview `detail.id` is not guaranteed to be an `AppListing` id at all. The
   *     fallback builder (`buildListingDetailPreview`) sets `id: row.appListingId ??
   *     row.id`, so on the fallback path it is the publish REQUEST's id, and every
   *     mod proc keyed on it would answer NOT_FOUND. That derivation lives in
   *     `appListingDetailModActions.detailListingStatus`, not here,
   *   - the right-rail ACTION CARD (primary action) and the clickable hero, for the
   *     same reason,
   *   - the `SmartCreatorCard` (a live tRPC surface; the read-only `CreatorChip`
   *     stands in so the submitter is still identified),
   *   - the header META LINE (`Updated:` + category), whose date is the publish
   *     request's submission time rather than a listing's `updated_at`,
   *   - the Details rail's REVIEWS, INSTALLS and UPDATED rows — the first two for the
   *     same reason as the chips (aggregates a shadow listing structurally cannot
   *     have), the third for the same reason as the meta line above. All three
   *     omissions are decided inside the pure row builder, not here.
   *   - the related-listings rail and the back-to-store link.
   *
   * The Details ACCORDION itself is KEPT: kind / category / rating are exactly the
   * scalars a moderator is reviewing, and they are the ones the posture can state
   * honestly.
   *
   * 🔴 THE BETA BADGE + NOTICE ARE ALSO **KEPT**, and that is a decision on this ledger
   * rather than an omission that was missed. Everything above is withheld because it is
   * LIVE, INTERACTIVE or an AGGREGATE a shadow listing structurally does not have; the beta
   * declaration is none of those. It is a presentational scalar the author set on the
   * listing, `getListingPreviewForReview` resolves it for a shadow by reading the PARENT
   * (beta is never staged, so the live row is the only place it exists), and it is exactly
   * the context a moderator needs while reviewing — "this
   * developer says the app is unfinished" changes how you read the screenshots and the
   * copy. Withholding it would show the reviewer a different page from the one approving
   * publishes. Its badge is deliberately placed in the identity block rather than in the
   * `!preview` meta line so this decision is not silently undone by that gate; both halves
   * have their own test with a positive control from the non-preview arm.
   *
   * Used by the moderator listing-media review to render an unapproved SHADOW listing
   * as a store preview. Every omission above has its own test, each paired with a
   * positive control from the non-preview arm.
   */
  preview?: boolean;
}

export function AppListingDetailBody({
  detail,
  canOpenPage = false,
  preview = false,
}: AppListingDetailBodyProps) {
  // 🔴 THE `⋮` MENU — ITEM SET, ORDER, LABELS, GATING AND MODALS — LIVES IN THE
  // SHARED `AppListingActionsMenu`, NOT HERE. It used to be written out inline in
  // this file; the store CARD now renders the same menu, and a second copy is
  // exactly how these two surfaces drifted over the CTA glyph mapping (which had
  // to be pulled out into `appListingActionGlyph.ts` after the fact). Everything
  // the old block explained — why the modals are siblings of the `Menu` rather
  // than of a `Menu.Item`, why the report affordance's two prop bags must both be
  // spread, why the mod set is an intersection rather than a hand-rolled list —
  // moved with the code and is documented there. The ONE exception is the review
  // modal: this body owns it (see `canReview` below) and the menu hands its item to it.
  //
  // What stays here is only what is TRUE OF THIS SURFACE: the trigger's geometry
  // (Mantine's default size + a 20px glyph, `variant="light"`), and `preview`.

  // Hero click-to-launch — the banner is an affordance for the SAME destination
  // as the primary CTA, derived FROM that CTA (`getDetailPrimaryAction`) rather
  // than by re-deriving the kind matrix, so the two cannot drift apart.
  //
  // 🔴 ON-SITE `open` ONLY. Three deliberate exclusions, each a decision:
  //   - `visit` — both the off-site listing AND the on-site raw-origin "Open
  //     live" escape hatch. Silently shipping a viewer off-platform from what
  //     reads as decorative art is a surprise; an off-site destination deserves
  //     the labelled, new-tab "Visit ↗" button, so the banner stays inert. The
  //     `!external` guard says the same thing structurally, in case a future
  //     `open` ever carries `external: true`.
  //   - no href (`info` model-slot / `connect` stub) — nothing to launch, and
  //     `DetailPrimaryAction.href` is optional, so this is a real branch.
  //   - `preview` — the moderator listing-media review renders this body
  //     READ-ONLY and omits the entire action column. A clickable banner there
  //     would put a live launch back onto an UNAPPROVED shadow listing, which is
  //     precisely what that posture exists to prevent.
  const primaryAction = getDetailPrimaryAction(detail, { canOpenPage });
  // Tagged with the `detail` surface exactly like the Open CTA, so the two stay one destination.
  const heroLaunchHref =
    !preview && primaryAction.mode === 'open' && !primaryAction.external && primaryAction.href
      ? withAppSurface(primaryAction.href, 'detail')
      : null;
  // One `detail_view` per mount (acquisition funnel). Never in the moderator preview.
  useAppStoreDetailView(detail.id, !preview);
  const visibilityBadge = visibilityBadgeFor(detail.restrictedAudience, detail.kind);
  const categoryHref = appsStoreCategoryHref(detail.category);

  // REVIEW ENTRY POINTS: the `⋮` item, the Reviews-heading button and the empty-state
  // CTA all open THIS one modal, so the page never holds two review forms. Same gate as
  // the menu's item (`useCanReviewListing`; the detail surface admits viewer actions).
  const canReview = useCanReviewListing({
    ownerUserId: detail.creator?.id ?? null,
    listingKind: detail.kind,
  });
  const [reviewOpened, reviewModal] = useDisclosure(false);
  const showReviewCta = !preview && canReview;

  return (
    <Stack gap="lg">
      {/* The cover carries two overlaid controls: the circular back button (top-left,
          a live-surface affordance — omitted in preview) and the `⋮` menu (top-right).
          Both are SIBLINGS of the launch anchor inside HeroCover, never children of
          it, so the banner nests no controls. */}
      <Box pos="relative">
        <HeroCover
          coverUrl={detail.coverUrl}
          coverVideoUrl={detail.coverVideoUrl ?? null}
          category={detail.category}
          name={detail.name}
          slug={detail.slug}
          launchHref={heroLaunchHref}
        />
        {!preview && (
          <ActionIcon
            component={Link}
            href={APPS_STORE_HREF}
            aria-label="Back to store"
            variant="filled"
            color="dark"
            radius="xl"
            size="lg"
            pos="absolute"
            top={12}
            left={12}
            style={{ opacity: 0.85 }}
          >
            <IconArrowLeft size={18} />
          </ActionIcon>
        )}
        <Box pos="absolute" top={12} right={12}>
          <AppListingActionsMenu
            listing={{
              id: detail.id,
              slug: detail.slug,
              kind: detail.kind,
              kindData: detail.kindData,
              creatorUserId: detail.creator?.id ?? null,
            }}
            surface="detail"
            preview={preview}
            onOpenReview={reviewModal.open}
          />
        </Box>
      </Box>

      {/* HEADER — the icon overlaps the cover's bottom edge; title, tagline and the
          one-line meta row sit beneath it. */}
      <Stack gap={4}>
        <Stack gap="xs" style={{ minWidth: 0 }}>
          {/* Icon and title share one row: the icon overlaps the cover's bottom edge, so
              its visible half sits level with the title instead of stacking above it. */}
          <Group gap="md" wrap="nowrap" align="center" style={{ minWidth: 0 }}>
            <Avatar
              src={detail.iconUrl ?? undefined}
              alt=""
              radius="md"
              size={88}
              style={{
                marginTop: -44,
                marginLeft: 16,
                border: '4px solid var(--mantine-color-body)',
              }}
              data-listing-icon-placeholder={detail.iconUrl == null ? '' : undefined}
              styles={{
                placeholder: {
                  background: listingPlaceholderGradient({
                    slug: detail.slug,
                    category: detail.category,
                    surface: 'icon',
                  }),
                  color: 'var(--mantine-color-white)',
                  fontWeight: 700,
                },
              }}
            >
              {appInitial(detail.name, detail.slug)}
            </Avatar>
            <Box style={{ minWidth: 0, flex: 1 }}>
              {/* 🔴 THE BADGE SITS WITH THE TITLE, NOT IN THE META LINE beside the category
                    badge — which is where it would naturally go, and which would be wrong
                    here. That whole Group is `!preview`-gated (its `Updated:` date is the
                    publish request's submission time in preview, not a listing's
                    `updated_at`), so a beta badge placed there would inherit an omission
                    decided for a completely unrelated reason and vanish from the moderator
                    preview. See the `preview` prop's omission ledger: the beta notice is
                    explicitly KEPT. Here it is part of the identity block, which preview
                    renders. */}
              <Group gap="xs" wrap="nowrap" align="center" style={{ minWidth: 0 }}>
                <Title order={2} className="line-clamp-2">
                  {detail.name}
                </Title>
                {detail.isOfficial && <AppListingOfficialBadge />}
                {detail.isBeta && (
                  <Badge
                    color="violet"
                    variant="light"
                    size="sm"
                    style={{ flexShrink: 0 }}
                    data-testid="apps-listing-beta-badge"
                  >
                    Beta
                  </Badge>
                )}
                {/* RESTRICTED VISIBILITY — beside Beta, in the identity block, for the same
                      reason Beta is here: preview renders this block. `restrictedAudience` is
                      already viewer-scoped server-side; `visibilityBadgeFor` owns the copy. */}
                {visibilityBadge && (
                  <Tooltip label={visibilityBadge.tooltip} withArrow multiline w={240}>
                    <Badge
                      color="gray"
                      variant="light"
                      size="sm"
                      leftSection={<IconEyeOff size={12} aria-hidden />}
                      style={{ flexShrink: 0, cursor: 'help' }}
                      data-testid="apps-listing-detail-visibility"
                    >
                      {visibilityBadge.label}
                    </Badge>
                  </Tooltip>
                )}
              </Group>
            </Box>
          </Group>
          <Stack gap={6} style={{ minWidth: 0 }}>
            {detail.tagline && (
              <Text c="dimmed" size="sm" className="line-clamp-2">
                {detail.tagline}
              </Text>
            )}
            {/* FORK PROVENANCE — "Forked from …". In the identity block, and rendered in preview
                  too: it is presentational, and the server has already decided whether the
                  parent may be named for this viewer. Not behind the fork rollout flag. */}
            <ListingForkAttribution forkOf={detail.forkOf} />
            {/* 🔴 The PUBLIC collaborator byline. `detail.collaborators` has ALREADY been
                  filtered server-side to ACCEPTED **and** `displayed` seats and projected
                  to `{id, username, image}` — this renders it verbatim and applies no
                  policy of its own (see ListingCollaboratorByline's header). */}
            <ListingCollaboratorByline collaborators={detail.collaborators} />
            {/* The creator identity lives in the right rail's CreatorCard on the live
                  page; in preview that rail is omitted, so the lightweight chip stands
                  in rather than leaving a moderator with no submitter at all. */}
            {preview && <CreatorChip creator={detail.creator} />}
          </Stack>

          {/* META LINE — one row: stat chips │ date (clock glyph) │ category, so the page
            header stays a single line under the title.
            🔴 The `⋮` menu moved onto the cover's top-right corner; see the cover block
            above. It is the SHARED `AppListingActionsMenu` with `surface="detail"`, and
            that string is what keeps "Leave a review" and "Report" on this surface.
            🔴 There is NO TAG ROW: a listing has no tags, and inventing one from the
            category would duplicate the badge beside it. */}
          <Group gap="sm" wrap="wrap" align="center" data-testid="apps-listing-meta">
            <StatChips detail={detail} preview={preview} />
            {!preview && (
              <>
                <Group gap={4} wrap="nowrap">
                  <IconClock size={14} aria-hidden />
                  <Text size="xs" c="dimmed">
                    Updated: {formatDate(detail.updatedAt)}
                  </Text>
                </Group>
                {detail.category && (
                  <>
                    <Divider orientation="vertical" />
                    {/* A LINK to the store filtered to this category, the way the model
                      page links its category to `/tag/<name>`. The store keeps its
                      filters in the URL (`appsStoreQueryParams.ts`), and
                      `appsStoreCategoryHref` builds exactly the URL the store's own
                      category filter writes. A category the store cannot filter by gets
                      no href and stays a plain badge — a link there would land on the
                      unfiltered grid. */}
                    {categoryHref ? (
                      <Badge
                        component={Link}
                        href={categoryHref}
                        size="sm"
                        color="blue"
                        style={{ cursor: 'pointer' }}
                        data-testid="apps-listing-category"
                      >
                        {marketplaceCategoryLabel(detail.category)}
                      </Badge>
                    ) : (
                      <Badge size="sm" color="blue" data-testid="apps-listing-category">
                        {marketplaceCategoryLabel(detail.category)}
                      </Badge>
                    )}
                  </>
                )}
              </>
            )}
          </Group>
        </Stack>
      </Stack>

      {/* TWO COLUMNS — spans, source order and `order={{sm}}` all copied from
          `ModelVersionDetails`, including the part that looks backwards: the RAIL is
          FIRST in the DOM and carries `order={{sm:2}}`, which moves it to the right on
          a wide container. Below the `sm` CONTAINER breakpoint the order props stop
          applying and the base span of 12 stacks the two, so the rail lands ABOVE the
          content on a phone — the primary action, creator and details before the
          screenshots and prose. That is the model page's own mobile behaviour (its
          Download card stacks first the same way), and it is deliberate here for the
          same reason: on a small screen the way IN should not be below a gallery.
          🔴 Do not "fix" the source order to put the main column first — that silently
          changes the mobile stack. Pinned in `AppListingDetailBody.browser.test.tsx`. */}
      <ContainerGrid2 gutter={{ base: 'xl', sm: 'sm', md: 'xl' }}>
        <ContainerGrid2.Col
          span={{ base: 12, sm: 5, md: 4 }}
          order={{ sm: 2 }}
          className={galleryClasses.railCol}
          data-testid="apps-listing-rail-col"
        >
          <Stack gap="md">
            {/* Action card — the primary CTA, in the rail, as a real button. */}
            {!preview && (
              <Card withBorder data-testid="apps-listing-action-card">
                <Card.Section inheritPadding py="sm" px="sm">
                  <PrimaryAction
                    detail={detail}
                    canOpenPage={canOpenPage}
                    visitRedirectHref={
                      detail.kind === 'offsite' ? appVisitHref(detail.id, 'detail') : null
                    }
                  />
                  {/* "Work on this app" for the app's team, in place of Fork; "Fork" for
                      everyone else with App Assistant and its flag, on a forkable, publicly
                      visible on-site app. */}
                  <ListingTeamOrForkButton listing={detail} />
                </Card.Section>
              </Card>
            )}

            {/* Creator card. `{ id }` is all it needs — `CreatorCardSimple` fetches the
                rest through the PUBLIC `user.getCreator` procedure (verified public:
                `user.router.ts`), which matters because this page is anon-reachable by
                design. Tips are OFF: buzz tipping is keyed on an entity type the buzz
                service knows, and `AppListing` is not one of them. */}
            {!preview && detail.creator && (
              <Box data-testid="apps-listing-creator-card">
                <SmartCreatorCard user={{ id: detail.creator.id }} tipsEnabled={false} />
                {/* The developer's track record (or the Official badge on an Official
                    listing). The card already shows "Joined <date>". */}
                <Box mt={6} px={4}>
                  <DeveloperTrackRecord creator={detail.creator} isOfficial={!!detail.isOfficial} />
                </Box>
              </Box>
            )}

            <DetailsPanel detail={detail} preview={preview} />
          </Stack>
        </ContainerGrid2.Col>

        <ContainerGrid2.Col
          span={{ base: 12, sm: 7, md: 8 }}
          order={{ sm: 1 }}
          className={galleryClasses.mainCol}
          data-testid="apps-listing-main-col"
        >
          <Stack gap="lg">
            {/* AUTHOR-DECLARED BETA NOTICE.
                🔴 PLACED HERE, AT THE TOP OF THE MAIN COLUMN, AND **NOT** BESIDE THE TWO
                ALERTS AT THE BOTTOM OF THIS COLUMN. That pair
                (`shouldShowOffsiteDisclosure` / `shouldShowConnectCapability`) is documented
                as MUTUALLY EXCLUSIVE BY CONSTRUCTION — exact complements over one shared
                domain, with a test pinning "never both, never neither" — and adding a third
                condition into that block is explicitly warned against there. This is an
                independent signal on an independent predicate, so it gets its own place
                rather than breaking that invariant. Above the description is also where it
                belongs on its own merits: "this app is unfinished" is context for reading
                everything below it.
                🔴 RENDERED IN PREVIEW TOO (no `!preview` gate) — a deliberate ledger entry,
                see the `preview` prop's docstring. It is purely presentational, and a
                moderator reviewing a shadow listing should see the beta framing they are
                approving.
                🔴 PLAIN TEXT. `detail.betaMessage` is rendered as a text node inside
                `<Text>` — NOT through `AppListingDescription`/`CustomMarkdown` like the
                description below, and never through `dangerouslySetInnerHTML`. This is
                unreviewed author copy (beta is a trivial patch field), so it must not be
                able to mint a link, an image, or any element at all. */}
            {detail.isBeta && (
              <Alert
                variant="light"
                color="violet"
                icon={<IconFlask size={16} />}
                title="This app is in beta"
                data-testid="apps-listing-beta-notice"
              >
                <Text size="sm">
                  {/* The message is OPTIONAL, so the alert has to stand on its own without
                      one — an author who ticks the box and writes nothing still gets a
                      complete sentence rather than an empty box. */}
                  {detail.betaMessage ??
                    'The developer has marked this app as still in development — expect changes and rough edges.'}
                </Text>
              </Alert>
            )}

            {/* Description — ABOVE the screenshots. The description is what tells a
                reader what the app IS; the gallery is supporting evidence for that
                claim, so leading with pictures made the reader scroll past the
                answer to reach it. 🔴 The DOM order here is the presentation
                decision and is pinned by a test that asserts the two nodes'
                relative document position — a test that merely asserts both are
                present passes in either order, which is exactly the defect.

                Rendering goes through the shared `AppListingDescription` (still
                `CustomMarkdown` underneath — no `dangerouslySetInnerHTML`), which
                is the single place the markdown element allowlist is stated. Under
                the model page's `ContentClamp maxHeight={460}`; the clamp is this
                surface's layout choice, not part of the shared rule. */}
            {detail.description && (
              <Stack gap="xs" data-testid="apps-listing-description">
                <ContentClamp maxHeight={460}>
                  <AppListingDescription description={detail.description} />
                </ContentClamp>
              </Stack>
            )}

            <ScreenshotGallery screenshots={detail.screenshots} name={detail.name} />

            {/* "What's new": approved versions' release notes. Live surface only; renders nothing
                while the server's `app-release-notes` flag is off. */}
            {!preview && <ListingReleaseNotesSection slug={detail.slug} />}

            {/* "N forks" + the published forks. Live surface only (a preview's `detail.id` is not
                guaranteed to be a listing id), and the section gates itself on the fork rollout
                flag — it issues no request while the flag is off. */}
            {!preview && <ListingForksSection listingId={detail.id} />}

            {/* Off-site external destination disclosure (mirrors the live detail).
                🔴 The condition lives in `shouldShowOffsiteDisclosure`, NOT here —
                it makes a security claim ("no account access, or permissions")
                that is FALSE of a listing with an OAuth app connected, and inline
                it was covered by nothing. Read that function's docstring before
                changing what the sentence says or when it appears. It replaces a
                `subKind === 'external-link'` test: identical rendering for every
                input produced by `app-listing.service` (truthiness on both
                sides), and for the mod-review preview builder identical except
                at `connectClientId === ''`, where the disclosure now SHOWS —
                see `shouldShowOffsiteDisclosure`'s docstring for why that is the
                safer answer. 🔴 This component is also rendered with a detail
                built by `buildListingDetailPreview` (`OffsiteReviewQueue`'s
                fallback), which is why that builder's `connectClientId`
                passthrough carries its own test. */}
            {shouldShowOffsiteDisclosure(detail.kindData) && (
              <Alert variant="light" color="blue" icon={<IconInfoCircle size={16} />}>
                This app runs entirely off-platform — no Civitai install, account access, or
                permissions.
              </Alert>
            )}

            {/* The POSITIVE half of the same permission signal (#4207).
                🔴 These two Alerts are MUTUALLY EXCLUSIVE by construction, not by
                convention: `shouldShowConnectCapability` is the exact complement
                of `shouldShowOffsiteDisclosure` over one shared domain, so
                exactly one renders for an off-site listing with a destination and
                neither renders otherwise. Do not add a third condition here, and
                do not inline either predicate — the disclosure makes a SECURITY
                claim and the reason it lives in a pure function is that inline in
                this JSX nothing could test it. The relationship (never both,
                never neither) is pinned as a single test in
                `__tests__/appListingDetailView.test.ts`.
                🔴 This is a CAPABILITY, not a kind: it selects a sentence, never
                a badge or a CTA. #4200 removed the off-site sub-kind and this
                must not reintroduce it by the back door. */}
            {shouldShowConnectCapability(detail.kindData) && (
              <Alert variant="light" color="blue" icon={<IconPlugConnected size={16} />}>
                This app runs off-platform, but can connect to your Civitai account — you&apos;ll be
                asked to sign in and approve access.
              </Alert>
            )}

            {/* WHAT that connect will actually ASK FOR — the enumeration behind the
                sentence immediately above.
                🔴 A FOURTH permission surface, and like the on-site `scopes` section
                below it does NOT belong to the mutually-exclusive off-site pair. Those
                two answer "does this leave the platform, and can it reach my account at
                all?"; this one enumerates the ask. Do not fold it into either predicate
                — they are exact complements over one domain and a third condition there
                breaks the invariant pinned in `__tests__/appListingDetailView.test.ts`.
                🔴 IT IS GATED ON THE DATA, NOT ON `shouldShowConnectCapability`, AND
                THAT IS NOT AN OVERSIGHT. Reusing the predicate would couple the
                enumeration to the sentence and reintroduce exactly the third-condition
                pressure the pair's docstring warns about. Same `length > 0` reasoning as
                the on-site section: on a store page, "no permissions" is better said by
                the absence of the section than by an empty box.
                ⚠ THE DATA GATE IS NARROWER THAN THE PREDICATE ONLY BECAUSE THE
                PROJECTION MAKES IT SO — an earlier draft of this comment asserted
                `connectScopes` is "[] for every listing that is not an off-site connect
                listing" as though it were free, and it was FALSE: a deleted OAuth client
                strands the mask (`onDelete: SetNull` nulls only `connectClientId`), and
                the projection then published scopes while the mutually-exclusive pair
                flipped to the "no account access, or permissions" sentence — two
                contradictory security claims stacked on one public page. The projection
                now gates on the client's presence too; read its comment before
                loosening either side.
                🔴 It renders through the SHARED `ListingPermissionsDisclosure`, the same
                component as the on-site section below, so the two listing shapes group
                and order their permissions identically. It cannot render
                `connectScopeJustifications` — see its docblock; that is structural, not
                a convention. */}
            {detail.connectScopes.length > 0 && (
              <ConnectScopesDisclosure scopes={detail.connectScopes} preview={preview} />
            )}

            {/* PRE-LAUNCH PERMISSION DISCLOSURE — what this app is permitted to do,
                shown BEFORE the viewer opens it.
                🔴 This is the third permission surface on this page and it does NOT
                belong to the mutually-exclusive off-site pair above. Those two answer
                "does this leave the platform, and can it reach my account at all?" for
                an OFF-SITE listing; this one enumerates the granted capabilities of an
                ON-SITE app, which the pair is silent about by construction. Do not fold
                it into either predicate — `shouldShowOffsiteDisclosure` and
                `shouldShowConnectCapability` are exact complements over one domain and a
                third condition there would break the invariant pinned in
                `__tests__/appListingDetailView.test.ts`.
                🔴 Rendered ONLY when there is something to disclose: an app approved with
                no scopes gets no section at all, rather than a reassuring empty box. That
                is why the guard is `length > 0` and not `BlockScopeList`'s own
                `emptyLabel` path — on a store listing, "no permissions" is better said by
                the absence of a permissions section than by a sentence nobody reads.
                Ported from the disclosure on the retired `/apps/<appBlockId>` route,
                which `blocks.getAppDetail` still serves.
                🔴 THE `preview` HEADING IS A CORRECTNESS FIX ON A REACHABLE PATH, NOT
                COPY AND NOT AN INVARIANT GUARD. `detail.scopes` is what is CURRENTLY
                approved; the review modal shows it beside `ManifestScopes`, the scopes
                the pending version is REQUESTING. Those differ exactly when a version
                escalates, and the confident natural-language heading was on the wrong
                one — so a moderator could read "This app can…" as the set they are
                approving and under-read the escalation, on the one surface where that
                call is made.
                🔴 REACHED VIA THE OWNER-REPUBLISH RE-REVIEW, which is why a
                "preview means an off-site shadow" reading is wrong. There are FOUR
                writers of `AppListingPublishRequest.appListingId`, and two copy the
                kind from the target rather than hardcoding `'offsite'`:
                `offsite-moderation.service.ts`'s `routeRepublishToReviewInTx` writes
                `kind: listing.kind` against the LIVE listing id — so an approved
                ON-SITE app that is self-unpublished and republished with a changed
                asset produces a `kind: 'onsite'`, non-shadow request whose
                `appListingId` is a live on-site listing WITH a non-null `appBlockId`.
                `getListingPreviewForReview` is deliberately not status-filtered and
                runs `projectListingDetail` verbatim, so `scopes` is non-empty and this
                section renders. `OffsiteReviewQueue` renders `ListingPreviewSection`
                with no kind gate, and already carries its own 🔴 comment that
                "`kind === 'onsite'` NO LONGER IMPLIES 'a media revision'" for exactly
                this producer; its `ONSITE_REPUBLISH_ROW` fixture is that shape.
                ⚠ An intermediate version of this comment claimed the branch was
                UNREACHABLE and that the heading was therefore an invariant guard. That
                was wrong, and wrong in the dangerous direction — it licensed deleting a
                heading and a test that both guard a live moderator-facing path. It
                counted two of the four writers.
                🔴 DO NOT RESTATE THE WRITER COUNT HERE — an earlier draft said "four",
                and nothing asserted it. The set is pinned as `LISTING_REQUEST_PRODUCERS`
                in `src/server/services/blocks/__tests__/offsite-listing.onsite-revision.service.test.ts`,
                which fails on GROWTH and SHRINK. What matters for THIS branch is not the
                number but that AT LEAST ONE writer copies the kind from a LIVE listing —
                that is what makes it reachable, and it stays true however many exist.
                ✅ The contradiction this comment used to flag is RESOLVED (2026-09-12).
                `app-listing-history.service.ts` no longer asserts "exactly THREE create
                sites" / "the ONLY writer that can emit `onsite`" / "every on-site row is
                a shadow"; it now points at the same ledger. The two files no longer
                disagree, so there is nothing left to reconcile by hand. */}
            {detail.scopes.length > 0 &&
              (preview ? (
                <Stack gap="xs" data-testid="apps-listing-permissions">
                  <Group gap="xs">
                    <ThemeIcon variant="light" color="blue" size="sm" radius="xl">
                      <IconShieldCheck size={14} />
                    </ThemeIcon>
                    <Title order={4}>Currently granted permissions</Title>
                  </Group>
                  <BlockScopeList scopes={detail.scopes} />
                </Stack>
              ) : (
                // Same renderer as the connect disclosure; do not reintroduce a flat path.
                <ListingPermissionsDisclosure
                  permissions={blockScopePermissions(detail.scopes)}
                  title="This app can…"
                  testId="apps-listing-permissions"
                />
              ))}
          </Stack>
        </ContainerGrid2.Col>
      </ContainerGrid2>

      {/* Recent reviews — thumbs/recommend list (mod-filtered, escaped plain text).
          Full-width below the grid, with the model page's `Title order={2}` section
          heading. Omitted in preview: a shadow listing has no review rows and we must
          not query them. */}
      {!preview && (
        // 🔴 `id` is the jump TARGET for the Details rail's "Reviews" row, which is a
        // link a viewer can follow (a tester found the rail's reviews line and
        // reasonably expected it to take them somewhere). Renaming or removing this id
        // silently breaks that link — an `href="#…"` to a missing id is inert with no
        // error — so it is pinned by `appListingReviewsAnchor.test.ts`.
        // Not a `scrollIntoView` handler: a real fragment link works with the keyboard,
        // with middle-click, and before hydration, and it survives being copied.
        <Stack gap="md" id={LISTING_REVIEWS_ANCHOR_ID}>
          <Divider />
          <Group justify="space-between" align="center" gap="sm">
            <Title order={2}>Reviews</Title>
            {showReviewCta && (
              <ReviewListingTrigger appListingId={detail.id} onOpen={reviewModal.open} />
            )}
          </Group>
          <AppListingReviews
            appListingId={detail.id}
            onLeaveReview={showReviewCta ? reviewModal.open : undefined}
          />
        </Stack>
      )}
      {showReviewCta && (
        <ReviewListingModal
          appListingId={detail.id}
          opened={reviewOpened}
          onClose={reviewModal.close}
        />
      )}

      {/* Not in preview: a shadow listing has no comments to load. */}
      {!preview && (
        <AppListingComments serialId={detail.serialId} ownerUserId={detail.creator?.id ?? null} />
      )}

      {/* `id` is the target of the Details panel's related-rail link (RELATED_RAIL_ANCHOR_ID). Omitted in preview: live, tRPC-backed surface. */}
      {!preview && (
        <Stack gap="lg" id={RELATED_RAIL_ANCHOR_ID}>
          <Divider />
          <RelatedListings
            listingId={detail.id}
            category={detail.category}
            creator={detail.creator}
          />
        </Stack>
      )}
    </Stack>
  );
}

/**
 * The action card's second button: "Work on this app" when the viewer is on the app's team (the
 * server's `getWorkTarget` answers them), otherwise Fork. The target is read only for a viewer
 * with App Assistant and the `app-blocks-work-on-app` flag, and only for an on-site listing.
 */
function ListingTeamOrForkButton({ listing }: { listing: ListingDetail }) {
  const workOffered = useWorkGate() && listing.kind === 'onsite';
  if (!workOffered) return <ListingForkButton listing={listing} />;
  return <ListingTeamOrForkButtonBody listing={listing} />;
}

function ListingTeamOrForkButtonBody({ listing }: { listing: ListingDetail }) {
  const target = useWorkTarget({ listingId: listing.id }, true);
  if (target) return <WorkOnAppButton slug={listing.slug} />;
  return <ListingForkButton listing={listing} />;
}
