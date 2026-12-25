# Models landing

The `/models` page shows a **Spotlight** hero (moderator-made cards), then shelves:
**Hot**, **For you** and **Recently viewed**, then an **All models** heading over the usual category tags and feed. Each shelf is one row of model cards
that scrolls sideways: feed-size cards (one feed column, 320px) at `md` and up, compact 220px cards
below. The feed controls (audience, sort, filters) stay in the sub-navigation.

## When it shows

- Behind the `modelsLanding` feature flag (Flipt key `models-landing`). Off, the page is the plain
  feed, no landing request is made, and model pages record no recent views.
- Not on a creator's listing (`?username=`), and not while the feed answers a search
  (`?query=` with `modelFeedSearch` on).

## Customizing

- A signed-in viewer the flag grants can switch all of it off under Settings > Features.
- On `/models` the sub-navigation gear opens a menu: "Customize this page" and "Customize
  navigation". The page modal turns Featured, Hot, For you and Recently viewed on or off, one by one
  or all together, and saves them to `settings.modelsLanding.hidden`.
- A hidden section is not fetched: hidden Featured skips `landingSpotlight.getCards`, hidden Hot skips `getLanding`;
  with every section hidden the page is the plain feed. Hiding Recently viewed also stops recording
  model page views.
- `/music` has the same gear over its own sections (`music.md`, Customize this page): both pages
  use `LandingSectionsSettingsModal` and `useHiddenPageSections` (`src/components/Landing/`).

## Shelves

| Shelf           | Procedure                                                         | Shown when                                                                                          |
| --------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Hot             | `model.getLanding({ browsingLevel })`, public (returns `{ hot }`) | always (12 models, Hot sort)                                                                        |
| For you         | `model.getForYouShelf({ browsingLevel })`, signed in              | the viewer is in the personal Hot lead cohort and at least 4 of their lead models resolve (up to 7) |
| Recently viewed | `model.getRecentShelf({ ids, browsingLevel })`, public            | the viewer opened a model page; up to 12, latest first                                              |

- **Hot** is hydrated as a signed-out viewer and cached in Redis per domain and browsing level
  (`CacheTTL.sm`). It is edge-cached for signed-out callers only.
- **For you** reads the personal Hot lead (see `getPersonalLeadModelIds`) and loads after the
  feed's first page. Its response is never cached. Node computes up to 7 lead models; the Go feed
  service still computes 6 until its own change ships, and both share the lead cache entry, so a
  viewer whose lead feed-go cached last sees 6 until that entry expires (an hour).
- **Recently viewed** ids live in the browser (`src/store/recent-models.store.ts`). Each card's menu
  has "Remove from recently viewed", and the heading has "Clear all".
- The client applies the viewer's hidden preferences to every shelf.
- Every procedure answers empty while the flag is off.

## Spotlight (the hero)

- `/models` and `/music` show the live cards of their surface in the hero, and nothing when no card
  is live or the read fails.
- Cards live in the `LandingSpotlightCard` table, per `surface` (Models | Music, each with its own
  order), with no featured entity: a title, a hook, a cover (an image or video uploaded through
  `/api/v1/image-upload`, or an existing one a moderator or the official account uploaded), an
  optional link for the whole card, up to 2 buttons (each with a link, an optional style
  `filled | light | outline | white` and colour; by default the first is filled and the second light,
  blue), up to 3 badges (text and colour) and a panel `color` (a theme colour, default indigo). A link is a site path, resolved on the viewer's domain,
  or an `https://` URL, opened behind the leaving-the-site warning.
- Read: `landingSpotlight.getCards({ surface })`. The first 7 enabled cards by position whose cover
  is scanned, visible and rated PG, and, when the cover comes from a post, whose post is published and not private
  (a Music card's song, when it names one, is held to the same);
  cached per surface (`CacheTTL.sm`), the same for every viewer,
  busted on every write, edge-cached for signed-out callers. A failed read logs and caches an empty
  hero for the TTL.
- Writes: `/api/mod/landing-spotlight-card/{list,create,update,delete,reorder,enable,disable}`.
  `create` adds a card first in order, disabled; any edit disables it. Any moderator credential may
  create, edit and enable (`enable` takes the `updatedAt` reviewed and answers CONFLICT if the card
  changed since); `reorder` and deleting a live card take a signed-in moderator session. Every write
  returns the card with `live` and `skipReason`. People use `/moderator/spotlight` (both surfaces;
  each card shows its cover and, from `list`'s `heroPosition`, its place on the hero); agents use
  `spotlight.mjs card …` (mod-actions skill).
- A write busts the surface's entry. Signed-out pages can lag a few minutes: the edge copy lives
  180 s plus a 30 s stale window, and a browser may keep its copy up to 60 s more.
- The hero is the **Stage** (`src/components/Landing/SpotlightLayout.tsx`, shared with /music): a
  panel tinted with the active card's `color`, fading to the next card's when it changes. At `md`
  and up: the card's square cover, then its badges, title (two lines at most) and hook (three lines at
  most) with the buttons at the bottom, then "Up next": the cards that come next, as many square cards
  as fit beside the words (two at 1440px, at most three on wider screens), under an "n / N" counter and
  previous/next arrows. The cards are a queue: next brings the first upcoming card on stage and sends
  the current one to the back, and an upcoming card jumps to itself. Where none fits, a thumbnail
  strip with the counter and arrows takes their place.
- Below `md` (phones and tablets) the Stage stacks: a 16:9 cover, the words, full-width buttons and
  the thumbnail strip, without the visible counter (screen readers still hear it). The strip scrolls
  to keep the active thumbnail in view and fades the end that has more; swiping the cover moves to
  the next or previous card.
- A progress bar along the Stage's bottom edge fills over 6 s, and the next card comes on when it is
  full. A mouse over the Stage (at `md` and up) or keyboard focus inside it pauses the bar until it
  leaves. Choosing a card by hand (an arrow, a tile, a thumbnail, a swipe, or ←/→ once the Stage has
  focus) restarts the bar. A pause button beside the arrows (at the end of the strip on phones)
  stops the rotation until it is pressed again. Each change slides the new card in from the side it comes from. Under
  `prefers-reduced-motion` there is no bar, no slide and no rotation.
- The first spotlight's `LandingSpotlight` table (rows featuring a model or song) is retired, and
  hand-applied migrations copied its rows into cards and then drop it. A row went live as a card only
  if it passed v1's checks on its model, version, article or song at the time, as cards do not
  re-check what they link to.

## Server seed

- Behind `modelsLandingSeed` (Flipt key `models-landing-seed`, dark: Flipt is the only switch). On,
  a full load of a bare `/models` (no query parameter at all) prefetches `landingSpotlight.getCards`,
  `model.getLanding` and `hiddenPreferences.getHidden` with the inputs the landing builds
  (`models-landing-seed.ts`, shared by both sides), so Featured and Hot are in the HTML. The page has
  no `getServerSideProps`: `_app.getInitialProps`' server branch decides from the flags it already
  reads, and only a seeded request loads the seed's server code
  (`src/server/utils/ssr-models-landing-seed.ts`) and adds `trpcState` and `landingSeed` to the page
  props. Off, or for any other request, it adds nothing; a client-side navigation never seeds, and
  costs no round trip. A bot-cache render is not seeded.
- The seed also renders the page unseeded (never failing it) for a request carrying an
  `Authorization` header (an API key's scope is not on the request `_app` hands the helpers), when
  the level the client will ask with is not the one the server would serve (a non-moderator's saved
  Blocked bit, a level over the domain's cap; conservative, since the seed would hold the same capped
  rows the client's fetch returns), past
  `MODELS_LANDING_SEED_TIMEOUT_MS` (300 ms), or on any failure. The client's level is computed from
  what `_app` hands the client, with the same `sessionBrowsingPreference` the session provider uses.
- Each prefetch is dehydrated under exactly the input the client asks with. The domain-cap
  middleware (`applyDomainFeature`) caps a copy of a procedure's raw input
  (`withDomainBrowsingLevels`), so Featured's `{ surface: 'Models' }` stays `{ surface: 'Models' }`
  in the server state; writing the level into the object itself made the client miss the seeded
  entry and fetch it again, so the hero was never in the HTML.
- Under a seeded landing the feed below it drops its first-row priority (#12543), so the two images
  below are the page's only priority ones.
- On a seeded page two images load at once and at high priority (`fetchpriority="high"`): the
  Featured stage's first cover, by the layout the likely largest image on a phone, and Hot's first
  card, the likely largest at desktop widths (and on every width when no card is live). Hot's first card renders
  without waiting for the visibility observer; the others still wait for it.
- The server cannot read the viewport, so a seeded shelf starts compact when the user agent looks
  like a phone, and the media query corrects it once mounted (text sizes inside fixed-size cards).
- Hidden sections are not read on the server: a hidden section renders nothing on either side, so
  its prefetch goes unused.

Code: `src/components/Model/Landing/`, `src/components/Landing/SpotlightCards.tsx`,
`src/server/services/model-landing.service.ts`, `src/server/services/landing-spotlight-card.service.ts`.
