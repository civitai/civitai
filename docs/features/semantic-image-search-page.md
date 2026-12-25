# Semantic image search: the search page

`/search/semantic` searches images by meaning: a text query, or "more like this" from an image
(an item in the image card menu, shown with the flag). It
reads the vector index described in [semantic-image-search.md](semantic-image-search.md). It is a
test surface for now, shown only to those with the `imageSearch` feature flag.

## Access

- `imageSearch` gates image search on the search pages: this page, /search/images and the Images
  entry, "more like this", and both procedures. Its Flipt key is `semantic-image-search`; until that
  flag exists it falls back to moderators only. Once it exists, Flipt overrides the static list in
  both directions, so keep moderators in its rule.
- The page's `getServerSideProps` and both procedures (`semanticImageSearch.search`, `.feedback`)
  check that flag; `.search` also accepts `feedSearch` (below). Search is open to signed-out visitors (rate-limited per IP at 20 a minute,
  60 for signed-in users); feedback requires a signed-in user.
- Env: `SEARCH_SERVICE_URL`, `SEARCH_SERVICE_TOKEN`, pointing at the search service, a read-only
  layer over Qdrant that runs in the cluster outside this repository (ask an infra owner for access).
  When the URL is unset, the procedure fails with a clear error.

## How a search runs

Code: `src/server/services/semantic-image-search.service.ts` decides the viewer's filters, builds
the Qdrant filter, asks the search service for ranked ids and hydrates them. The site only ever
asks for ids, never payload.

1. **Query.** Text goes to the service's `POST /v1/search` (collection `images`). The service
   corrects its spelling (SymSpell) and embeds it with `wemm-2b`; when it corrected the text, the
   page shows "Showing results for …". "More like this" goes through the service's read-only Qdrant
   pass-through (`/qdrant/collections/images/points/query`) by point id, with `rescore` and
   `oversampling: 2`, and makes no embedding call.
2. **Candidates.** The Qdrant filter the site sends covers:
   - the viewer's browsing level (`nsfwLevel`)
   - the chosen tags: every chosen tag must be present
   - excluded tags
   - base models
   - media type (the page offers images only until videos are embedded)
   - the chosen users, by username (none found returns nothing)
   - a posted-date range on `sortAt`
   - the viewer's hidden and blocked users
   - never an NSFW image on a base model whose license forbids NSFW, as on the image search index
3. **Hydration.** The candidate ids go through `getAllImages` with `ids`, the same database path
   the image feed uses. The page is returned in Qdrant's order. Qdrant's payload can lag Postgres,
   so it only proposes candidates: whatever hydration drops never reaches the page.
4. **Backfill.** When hydration drops candidates, more are fetched: up to 3 rounds of
   `3 × missing` candidates each, at most 100 ids per round. The cursor is an offset into the
   ranking, capped at 2000.

Tags that cannot be browsed are dropped from the tag filter, as on the image feed, and a filter
made only of such tags returns nothing. "More like this" refuses an image the viewer cannot see.
A signed-out visitor gets the site defaults for hidden tags and browsing add-ons.
The search applies the viewer's hidden images, tags and users, and the browsing-settings add-ons
(person-of-interest, minor and excluded tags), on the server. The image feed applies those in the
browser.

Moderators get the image feed's moderator view, which is wider than a regular viewer's.

## On /search/images, the header and the quick search

The original image search surfaces answer from the same search. `withSemanticImageSearch`
(`src/components/Search/semanticImageSearchClient.ts`) wraps their InstantSearch clients: a request
for the images index becomes a `semanticImageSearch.search` call, answered in Meilisearch's response
shape, and every other index passes through to Meilisearch.

- The browsing level comes from the `nsfwLevel=…` clauses `BrowsingLevelFilter` writes; base model,
  tags (by name), users (by username) and the posted-date range come from the widgets' refinements.
- InstantSearch pages by number, the search by an offset into its ranking, so the client remembers
  the offset each page starts at.
- There are no facet counts in a vector search. The widgets get choices only: every base model, and
  the tags and users already chosen; typing in the Tags or Users picker searches `tag.getAll` and
  `user.getAll`.
- An empty query shows a prompt instead of results, and a request refined by a filter the index
  cannot apply yet (aspect ratio, tools, techniques) returns nothing. The sidebar offers browsing
  level, posted date, users, tags and base model.
- `imageSearch` gates these surfaces too: without it, and without `feedSearch`, the Images entry
  is not offered and /search/images redirects to /search/models. With `feedSearch` on,
  /search/images redirects to /images instead (below).

## Search v3: searching the images feed

`feedSearch` (Flipt key `search-v3-feed`) switches a viewer from the search pages to searching the
feed they are on. It works on its own, without `imageSearch`, so rolling it out in Flipt moves
people from the old search to the new one; off is the old search. Flipt keys every signed-out
visitor as one entity, so a percentage rollout splits signed-in users only.

With it on:

- On /images the header bar filters the feed on Enter or blur (`?query=`), answered by
  `semanticImageSearch.search`. The feed's filters the index can apply carry into the search; the
  rest are greyed under "Not available while searching". Sort is locked to Best match, unless
  `imageSearchNewestSort` (Flipt key `image-search-newest-sort`, dark) is on: then the sort menu
  also offers Newest matches, the best matches by date (`?searchSort=newest`), sent as `sort: 'newest'`.
- /search/images redirects to /images with its query, user, base model and tags.
- A refused query (illegal, profane on green, real people with POI off, blocked words) is never
  searched, typed or arriving by link; the feed shows the search page's warning instead.
- A failed search falls back to the plain feed with a retry banner.

Code: `src/components/Image/Infinite/` (`image-feed-search.ts`, `useImageFeedSearch.ts`,
`ImageFeedSearchSummary.tsx`), `src/components/AutocompleteSearch/useFeedSearchSync.ts` and
`src/components/Search/search-refusal.ts`.

Other feeds search in place the same way, each behind its own flag (`FEED_SEARCH` in
`src/components/Search/search-target.ts`): models (`modelFeedSearch`, see
`semantic-model-search.md`) and articles (`articleFeedSearch`, Flipt `search-v3-articles`). Articles
reuse `semanticArticleSearch.search`, which also takes the feed's tags, period (as a published-since
bound), followed, bookmarks, hidden and collection; /search/articles redirects to /articles. Both
share `FeedSearchSummary` and `SearchSortLock`. Articles read `?query=` only on their own page
(`useFeedSearchQuery`), since other pages share the article filter params. Followed narrows the
index to the viewer's follows, and bookmarks, hidden and collection to their article ids (each up to
1,000; a longer list applies at hydration only).

**Show creators** in the browsing menu is off by default. Turn it on to show creator names and
avatars on eligible cards in the Images feed, its text, **More like this**, and uploaded-image search
results, and profile image reactions. Profile upload galleries omit the repeated creator badge.
Turning on **Show creators** requests the pictures needed for these badges. Mixed feeds can also
request profile pictures for song cards when the setting is off.

## Similar-image hover preview

On supported gallery cards, the separate `similar-images-hover-preview` flag adds a preview to
the existing **More like this** button when the primary input supports hover. Hovering over the
button can show up to six matches. Hovering elsewhere on the card does not start a search.
Clicking or tapping the button still opens the full search.

The preview uses the existing **More like this** ranking, visibility checks, and rate limits.
It does not apply a minimum similarity score or display numeric scores.

## More like this, steered by text

On the images feed's "More like this" (`?similarTo=`), two inputs steer the matches: **More of**
(`?steer=`) moves them toward a text, and **Less of** (`?steerNot=`) away from one. Moderators only
for now: `moreLikeThisText` (dark; Flipt `more-like-this-text` is its only switch), on top of
`moreLikeThis`. With the flag off, the texts are dropped and the search is plain More like this.

- Each text is 1-200 characters. A search runs on Enter, never per keystroke. Clearing the anchor
  (or typing a query) clears both texts.
- The texts are searched as typed: no spelling correction, and no normalisation beyond trimming.
- Each text goes through the same checks as a typed query: the profanity check on civitai.com, and the
  word checks. A refused text refuses the whole search, a "Less of" text included, so steering away
  from a refused subject returns no results. A text the checks narrow narrows the search's levels, as a
  query would.
- The search service composes one query vector from the anchor and the texts, and its query guard
  judges each text and that vector. The anchor's level cap, visibility check and hydration are the same
  as plain More like this.
- Prefer (a tag) is not combined with steer texts: while either text is set, the Prefer chips show as
  off.
- Searches are audited like any other: path `steered` (or `refused_steer`), with the More of text in
  `query` and the Less of text in `negativeQuery`.

Code: `MoreLikeThisText.tsx` (the inputs), `semantic-image-search.service.ts` (the checks),
`semantic-search-client.ts` (`POST /v1/steer`).

## Search by uploaded image

A moderator drops an image file on the header search bar, on any target, and the `/images` feed
shows images like it, with the feed's filters applied. Moderators only, session only (no API
keys); the bar takes a file only with `imageSearchUpload` (Flipt `image-search-upload`),
`feedSearch` and `moreLikeThis` on. `/search/by-image` redirects to `/images`.

The upload lives in an in-memory store (`search-upload.store.ts`), never in the URL, so a search by
upload cannot be shared and does not survive a reload. One upload at a time: a drop while one is
uploading or being checked is refused with a notice, as is a file of the wrong type, too large, or
more than one. Only `/images` reads it; the other feeds built on `ImagesInfinite` ignore it, and
while it is active the semantic search procedures get no input. A typed query, "more like this",
removing its chip, or a different signed-in user clears it. Errors under the chip are told by tRPC
code: busy (`TOO_MANY_REQUESTS`), expired (`NOT_FOUND`, `BAD_REQUEST`, `PRECONDITION_FAILED`),
refused (a refused check or `FORBIDDEN`), check-failed (a scan that failed) and unavailable
(anything else).

1. The browser uploads the file as a consumer blob. `imageSearchUpload.prepare` (source
   `{ kind: 'none' }` from the bar) submits an
   orchestrator workflow with one `imageScanning` step on the blob and keeps the upload as a cache
   record for an hour: owner, blob id and workflow id, never the blob's URL. Nothing is written to
   the database; the orchestrator expires the blob, as it does for generator uploads.
2. `imageSearchUpload.status` (polled) reports `pending`, `ready`, `refused` or `failed`. The scan
   gate (`search-upload-gate.ts`) reads the workflow and the blob's own verdict. It refuses a scan
   that has not answered within ten minutes, and any block or age flag, for moderators too. A
   refusal says only "This image can't be used for search." and is logged with ids only. A scan
   that failed reports `failed` with "We couldn't check this image. Please try again."; it is
   logged but raises no moderator alert, and dropping the same image again scans it afresh.
3. `imageSearchUpload.search` takes the upload id and the blob URL, re-checks the gate on every
   page, refuses an upload above the viewer's levels, caps results at the upload's level like "More
   like this", and asks the search service's `POST /v1/similar` with the blob URL. Hydration is
   the normal fetch path.

Limits: per user 10 uploads per 10 minutes and 50 per day (the router's limits, which moderators skip), plus 100 uploads and 1,000 search pages per day that count moderators too and refuse when their counter cannot be read; one unscanned upload at a time; and site-wide daily caps on uploads and search pages (`search.image-uploads-site-daily`, `search.image-searches-site-daily`, tunable from the `usage-limits` KeyValue row) that also refuse when their counter cannot be read. Results follow the viewer's own browsing level, capped at the upload's.

## Feedback and logging

- Every first page is logged to ClickHouse through `Tracker.search`, with index `images_semantic`.
  The filters JSON carries the filters, `resultCount` and `latencyMs`.
- Thumbs up or down plus an optional comment are written to the `Feedback` table, area
  `semantic-image-search`. They appear in the moderator feedback queue. Like every feedback area,
  it needs its own Flipt flag, `feedback-area-semantic-image-search`, turned on.
