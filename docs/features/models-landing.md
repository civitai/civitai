# Models landing

The `/models` page shows a **Spotlight** hero (hand-picked Civitai official models), then shelves:
**Hot**, **For you** and **Recently viewed**, then an **All models** heading over the usual category tags and feed. Each shelf is one row of model cards
that scrolls sideways. The feed controls (audience, sort, filters) stay in the sub-navigation.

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
- A hidden section is not fetched. With Featured and Hot both hidden there is no `getLanding` call;
  with every section hidden the page is the plain feed. Hiding Recently viewed also stops recording
  model page views.
- `/music` has the same gear over its own sections (`music.md`, Customize this page): both pages
  use `LandingSectionsSettingsModal` and `useHiddenPageSections` (`src/components/Landing/`).

## Shelves

| Shelf           | Procedure                                                                    | Shown when                                                                                          |
| --------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Hot             | `model.getLanding({ browsingLevel })`, public (returns `{ spotlight, hot }`) | always (12 models, Hot sort)                                                                        |
| For you         | `model.getForYouShelf({ browsingLevel })`, signed in                         | the viewer is in the personal Hot lead cohort and at least 4 of their lead models resolve (up to 6) |
| Recently viewed | `model.getRecentShelf({ ids, browsingLevel })`, public                       | the viewer opened a model page; up to 12, latest first                                              |

- **Hot** is hydrated as a signed-out viewer and cached in Redis per domain and browsing level
  (`CacheTTL.sm`). It is edge-cached for signed-out callers only.
- **For you** reads the personal Hot lead (see `getPersonalLeadModelIds`) and loads after the
  feed's first page. Its response is never cached.
- **Recently viewed** ids live in the browser (`src/store/recent-models.store.ts`). Each card's menu
  has "Remove from recently viewed", and the heading has "Clear all".
- The client applies the viewer's hidden preferences to every shelf.
- Every procedure answers empty while the flag is off.

## Spotlight (the hero)

- Rows live in the `LandingSpotlight` table, shared with the /music hero: `surface` Models | Music,
  each with its own order. A row features one entity by `entityType` + `entityId`: a `Model` on
  Models, an `Image` (a song) on Music; a mismatch is refused. There is no foreign key: a row whose
  entity is deleted stays, and the list shows it skipped as "model not found" (or "song not found").
  Music rows are described in `music.md` (Featured). The /models hero shows the first 7 enabled
  Models rows, by position, that pass the read-time checks: model published, public (not private, unlisted or marked mature), owned by the Civitai
  official account and not POI / minor / ToS-removed; version and article (when set) public, the
  article scanned and rated SFW; cover scanned, visible, rated PG, with its post published.
- `model.getLanding` reads it from its own Redis entry per domain (`CacheTTL.sm`), the same for
  every viewer: no hidden preferences apply. A failed read (a missing table included) logs and caches
  an empty hero for the TTL; Hot is unaffected.
- Writes: `/api/mod/landing-spotlight/{list,create,update,disable,delete,enable,reorder}`. `create`
  adds a row first in order, disabled; any content `update` disables it; `disable` is the brake.
  `enable`, `reorder` and deleting a live row take a signed-in moderator session (no API key or token
  of any kind); `enable` takes the `updatedAt` the person reviewed and answers CONFLICT if the row
  changed since. `list` and `reorder` take a `surface`; a row keeps its surface, and the model-only
  fields (`modelVersionId`, `coverImageId`, `articleId`, `isLaunch`) are refused on a Music row. The
  person side is the main app's `/moderator/spotlight` page (both surfaces; each row shows its
  thumbnail and, from `list`'s `heroPosition`, its place on the hero); the agent side is the
  mod-actions skill (`spotlight.mjs`).
- Add and edit take a pasted link, not ids: the model link on any domain or its path, with
  `?modelVersionId=` for a version, and an optional article link. The read-only
  `/api/mod/landing-spotlight/resolve` reads it after typing stops, or at once on paste, and
  returns the model's name, type, status and owner, whether it can be featured with the reasons it
  cannot (the message `create` would refuse with, else the hero's `skipReason`), and the covers
  `create` accepts: the official account's published PG images on the model, then its civitai.com
  showcase picks (a capped list), without those withheld from a moderator lacking the CSAM grant. The
  form shows a preview card, fills the title from the name until the moderator writes one, and picks
  the cover from that grid; Add or Save stays off until the model (and an article, if given) can be
  featured and a cover is picked. Only the latest link's answer is kept. An edit opens on the row's
  own links and checks them again. The write API still takes ids.
- At `md` and up the hero tile sits beside the rest, two per column: a 3x2 grid at 7, fewer columns
  for fewer rows, so no column is left empty.
- A write busts every domain's entry. Signed-out pages can lag a few minutes: the edge copy lives
  180 s plus a 30 s stale window, and a browser may keep its copy up to 60 s more.
- Below `md` (phones and tablets): one hero tile and a thumbnail strip (the layout, timer included,
  is `src/components/Landing/SpotlightLayout.tsx`, shared with the /music hero). It advances every 6 s, stops
  for good at the first interaction, and never advances under `prefers-reduced-motion`. Hidden when
  nothing is live.

## Spotlight v2 (cards)

- Behind `landingSpotlightCards` (Flipt key `landing-spotlight-cards`). On, `/models` and `/music`
  show the live cards of their surface in the hero; they show the v1 hero above while the flag is
  off, the read fails or no card is live.
- Cards live in the `LandingSpotlightCard` table, per `surface`, with no featured entity: a title, a
  hook, a cover (an image or video uploaded through `/api/v1/image-upload`, or an existing one a
  moderator or the official account uploaded), an optional link for the whole card, up to 2 buttons
  (each with a link, an optional style `filled | light | outline | white` and colour; by default the
  first is filled and the second light, blue) and up to 3 badges (text and colour). A link is a site
  path, resolved on the viewer's domain, or an `https://` URL, opened behind the leaving-the-site
  warning.
- Read: `landingSpotlight.getCards({ surface })`, empty while the flag is off for the viewer. The
  first 7 enabled cards by position whose cover is scanned, visible and rated PG; cached per surface
  (`CacheTTL.sm`), busted on every write, edge-cached for signed-out callers.
- Writes: `/api/mod/landing-spotlight-card/{list,create,update,delete,reorder,enable,disable}`.
  `create` adds a card first in order, disabled; any edit disables it. Any moderator credential may
  create, edit and enable (`enable` takes the `updatedAt` reviewed and answers CONFLICT if the card
  changed since); `reorder` and deleting a live card take a signed-in moderator session. Every write
  returns the card with `live` and `skipReason`. People use the Cards (v2) tab on
  `/moderator/spotlight`; agents use `spotlight.mjs card …` (mod-actions skill).
- Layout: `SpotlightLayout`, as v1. A small tile with a card link goes there; one without brings its
  card into the hero, where its buttons are.

Code: `src/components/Model/Landing/`, `src/components/Landing/SpotlightCards.tsx`,
`src/server/services/model-landing.service.ts`, `src/server/services/landing-spotlight.service.ts`,
`src/server/services/landing-spotlight-card.service.ts`.
