# Drop an image to search: phase 1 (moderators)

Search by uploaded image stops being a separate page with a "Started from" picker. A moderator
drops an image on the header search bar, from any tab, and the normal `/images` feed shows images
like it, with the feed's filters applied. `/search/by-image` goes away.

Phase 2 (everyone: capacity, alert volume, new-account limits, upload from a phone's picker) is a
separate plan and is out of scope here.

Lines marked _(inferred)_ are design choices made while rebuilding this plan from the approved
summary and the code, not taken from that summary. They are open to review.

## Fixed constraints

- **Uploads stay on their own procedure** (`imageSearchUpload.*` in
  `src/server/routers/image-search-upload.router.ts`), which keeps the upload checks, the per-user
  limits and the POST-only search. They never go through the public feed search
  (`semanticImageSearch.search`): that path has none of the upload checks, and its GET requests
  would put the upload URL in the query string.
- The upload search gains the feed's filters. `searchSemanticImages` already takes them; the
  router passes only `browsingLevel`, `limit` and `cursor` today.
- Uploads use the "no source" kind added by #11557 (`{ kind: 'none' }`), so nobody names the site
  item they started from.
- The upload procedures stay moderator-only whatever the flags say.
- One upload search at a time per user (the server already holds a per-user lock; the client must
  not fire a second one).

## Phase 1 steps

1. **Server: filters on the upload search.** `imageSearchUploadSearchSchema` takes the feed filter
   fields of `semanticImageSearchSchema` (tags, excluded tags, base models, model versions, media
   types, usernames, user ids, posted after/before, made on-site, with metadata), and the router
   passes them to `searchSemanticImages`. It does not take `query`, `imageId`, `sort` or the
   "more like this" steering fields _(inferred: an upload is the whole query, and it stays in
   similarity order as "more like this" does)_. Fix the stale doc on
   `prepareImageSearchUploadSchema.source`.
2. **Client: an upload store in place of the page.** A small in-memory store holds the current
   upload (file name, a local preview, and once prepared its upload id and blob URL). It replaces
   `pending-search-upload.ts`. Nothing about the upload goes in the URL, so a search by upload
   cannot be shared and does not survive a reload _(inferred: same rule the current code states)_.
   `useImageSearchUpload` always prepares with `{ kind: 'none' }`.
3. **Header search bar: drop from any tab.** A file dropped on the search bar in
   `AutocompleteSearch.tsx` starts the upload and goes to `/images`, whichever index the bar is on.
   Dropping a site image (an image link) keeps today's "more like this" behaviour. The bar accepts
   file drops only for a signed-in moderator with `feedSearch`, `moreLikeThis` and
   `imageSearchUpload` on _(inferred: the moderator check, so a flag rollout cannot offer a drop
   the server refuses)_.
4. **The `/images` feed answers from the upload.** In `ImagesInfinite.tsx`, while an upload is
   active it takes the place of a typed query or `?similarTo=`: the feed's filters go through
   `toSemanticImageSearchInput` to the upload search (`imageSearchUpload.search`), and results
   render through the same feed cards. Typing a query or opening "more like this" clears the
   upload _(inferred)_. While the upload is being checked, the feed shows that state, not the
   plain feed.
5. **A chip and its messages.** `ImageFeedSearchSummary.tsx` shows the upload as a removable chip
   (thumbnail and file name), like the "more like this" one. Under it, its own messages:
   - busy: a search or check is already running for this user;
   - upload expired: the upload is gone or past its lifetime, drop it again;
   - service down: the check or search could not run, try again later;
   - refused: the existing one-line refusal, never more detail.
     Errors are matched on the tRPC error code, not the text _(inferred)_.
6. **A drop that can't be used says so.** A file of the wrong type, too large, or more than one
   file shows a visible notice instead of doing nothing.
7. **Retire the page, then flags.**
   - `/search/by-image` becomes a redirect to `/images`; the "Search by image" button on the
     legacy image search page goes _(inferred: the drop on the bar is the way in; that page itself
     redirects to the feed for `feedSearch` users)_. Delete `ImageSearchUpload.tsx` and its source
     picker, moving its browser test to the new pieces.
   - Gate: `search-v3-feed` must be on for every moderator. Its rule targets a testers segment
     that matches `isModerator`; the site passes `isModerator` into the Flipt context as the
     string `"true"`/`"false"` (`buildFliptContext`, covered by
     `src/server/flipt/__tests__/flipt-eval-context.test.ts`). Confirm the live rule before merge.
   - `image-search-upload` is on for one user today. A flag-state change adds the moderators
     segment. It is prepared alongside this PR and merges only after this PR is live and the
     `search-v3-feed` check above has passed. That one user gets the new drop as soon as this PR
     deploys (see Order).

## Checks

Each one must be able to fail; for each, break the code once and watch it fail before trusting
the pass.

- **a. Filters reach the upload search.** A router test calls `imageSearchUpload.search` with
  feed filters and asserts `searchSemanticImages` received them; one with `query`/`imageId` asserts
  they were not passed. Fails if the router drops or forwards the wrong fields.
- **b. The upload guards still hold.** Existing router tests stay green: non-moderators are
  refused, API keys are refused, a GET search is refused, a second concurrent search is refused.
  Fails if a change moved uploads off the upload procedure.
- **c. Drop → feed.** A browser test drops a file on the search bar while it is on a non-image
  index and sees: navigation to `/images`, `prepare` called with `source: { kind: 'none' }`, the
  chip, and results from `imageSearchUpload.search` (never `semanticImageSearch.search`). No
  "Started from" anywhere.
- **d. Messages.** Browser tests for each chip message (busy, expired, service down, refused) and
  for an unusable drop (wrong type).
- **e. The old page redirects.** `/search/by-image` answers a redirect to `/images` on a dev
  server.

Before Justin's review: a moderator drives it in a real browser on the deployed site
(thumbnails, filters, R and above on .red).

## Order and rollback

Ship in this order; each step needs the one before it live:

1. #11557 (the no-source upload and its refusal alerts) deployed to production, and its table
   applied by hand in production and read back.
2. This PR merged and deployed. Moderators see no change yet: the upload flag is still off for
   them. The one user who already has `image-search-upload` on loses the old page and gets the
   drop on the bar at once. That is intended, not a regression.
3. Confirm `search-v3-feed` is on for every moderator; if it is not, a flag-state change turns it
   on for them first. The bar takes a file drop only with `feedSearch`, so adding moderators to
   the upload flag before this would give them a flag that does nothing.
4. The flag-state change adding moderators to `image-search-upload`.

Roll back in exact reverse:

1. Turn moderators off `image-search-upload` (revert the flag-state change from order step 4).
   The bar stops taking file drops and the server refuses uploads; nothing else changes.
2. If order step 3 needed a flag-state change for `search-v3-feed`, revert it only if feed search
   itself is the problem; it is not needed to undo upload search.
3. Revert this PR. The separate page and its source picker come back.
4. #11557 is reverted only after this PR is, since this PR depends on the "no source" kind.
