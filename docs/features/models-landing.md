# Models landing

The `/models` page shows shelves above the feed: **Hot**, **For you** and **Recently viewed**, then
an **All models** heading over the usual category tags and feed. Each shelf is one row of model cards
that scrolls sideways. The feed controls (audience, sort, filters) stay in the sub-navigation.

## When it shows

- Behind the `modelsLanding` feature flag (Flipt key `models-landing`). Off, the page is the plain
  feed, no landing request is made, and model pages record no recent views.
- Not on a creator's listing (`?username=`), and not while the feed answers a search
  (`?query=` with `modelFeedSearch` on).

## Shelves

| Shelf | Procedure | Shown when |
| --- | --- | --- |
| Hot | `model.getLanding({ browsingLevel })`, public | always (12 models, Hot sort) |
| For you | `model.getForYouShelf({ browsingLevel })`, signed in | the viewer is in the personal Hot lead cohort and at least 4 of their lead models resolve (up to 6) |
| Recently viewed | `model.getRecentShelf({ ids, browsingLevel })`, public | the viewer opened a model page; up to 12, latest first |

- **Hot** is hydrated as a signed-out viewer and cached in Redis per domain and browsing level
  (`CacheTTL.sm`). It is edge-cached for signed-out callers only.
- **For you** reads the personal Hot lead (see `getPersonalLeadModelIds`) and loads after the
  feed's first page. Its response is never cached.
- **Recently viewed** ids live in the browser (`src/store/recent-models.store.ts`). Each card's menu
  has "Remove from recently viewed", and the heading has "Clear all".
- The client applies the viewer's hidden preferences to every shelf.
- Every procedure answers empty while the flag is off.

Code: `src/components/Model/Landing/`, `src/server/services/model-landing.service.ts`.
