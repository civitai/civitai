# Ad Placements & Configuration

## Ad Providers

| Provider            | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Script                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| Sparteo             | Primary programmatic ads (.com). The consent prompt is Google's CMP (Privacy & messaging), loaded in `AdsProvider.tsx`. The tag loads alongside it, as Sparteo asks: where its config says GDPR applies, the tag holds bidding until the CMP answers (up to 10s, or 10 min while the message is on screen), then proceeds with whatever consent it has, passing the consent string to its Prebid build. The tag never loads on a gated page, and a gated page reached by client-side navigation after it loaded reloads without it; on image detail, per-page hides (`image.poi`, `image.minor`, collection `hideAds`) remove our own placements and push `no_ad: true` to the tag; a POI model page hides only our placements. Page `_vars` (`page_type`) are read after the tag's first second only in its SPA (dynamic) mode, enabled on Sparteo's side. The tag treats every URL change as a new page, so `_vars` are pushed once per URL change made through Next's router or `BrowserRouterProvider` (routed dialogs), not on a bare `history.replaceState`; the image detail modal pushes `page_type: 'image-modal'` (Sparteo already targets `images` and `models`), the other dialogs the page's own. The tag rescans the page on each push, so a placement covered by a dialog leaves the DOM (a classless box keeps its height) and every dialog open or close pushes again, just after the placements change | `www.flashb.id/universal/<site id>.js` (in `AdsProvider.tsx`) |
| Civitai Ads         | Direct ads on .red (`CivitaiAdUnit`); a unit under a dialog pauses serving and impressions until nothing covers it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `advertising.civitai.com/api/v1/serve`                        |
| Kontext (Megabrain) | AI-powered contextual ads                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `server.megabrain.co/sdk/js`                                  |

## Global Ad Enable/Disable Logic

The rules live in `resolveAdState` (`ad-state.ts`).

On .com, placements render wherever all of these hold, so their space is reserved from the first
paint of a server-rendered page (on a shell boot, once the region arrives):

- The user is not a member, or has turned ads on
- The route is not ad-free (`ad-free-routes.ts`): `/moderator`, three blocked collections, `/gift/*`,
  `/requests` pages and any path ending in `/edit`
- The page is not ad-gated: NSFW content, or a page that sets `suppressAds`
- The region is known (a shell boot learns it with the page's gate)

The Sparteo tag also needs the rules below. Where it can't load, the box stays: blocked (an ad
blocker, or Brave) it shows the support-us message, and before consent it stays empty.

- Not served from a local origin unless `NEXT_PUBLIC_LOCAL_ADS_ENABLED=true` opts it in. Dev mode
  (`NODE_ENV=development`) gets the same ads as production once opted in
- The browser is not Brave (it cosmetic-filters ad elements even when the tag loads)
- Third-party consent is given where it is required (CIPA, California only). Google's consent tag
  doesn't wait for it: it loads once the region is known, so Sparteo always has a CMP, and stops once
  a visitor rejects. The Sparteo tag, Google Analytics and embeds wait for acceptance. Either tag
  counts as running ad code, so a `/requests` page reached by client-side navigation reloads
- The footer's Google-CMP links show only while the consent tag renders (`consentTag`) and their law
  applies (`resolvePrivacyUi` in `privacy-ui.ts`): "Privacy Preferences" where GDPR applies, which
  reopens Google's European message, and "Do Not Sell or Share My Personal Information" where Google
  reports a US-state law, which opens Google's US-state opt-out dialog. Google's own opt-out link is
  turned off (`overrideDnsLink`, set in `AdsProvider.tsx`) because it lands below the window our
  layout fills. In California the footer shows only our "Manage cookies": rejecting there stops every
  ad and analytics script, so the opt-out link would be a second item doing less

On .red, the direct units request an ad as soon as they render, so placements render only where
every rule above holds (the ad gate aside, which is .com only).

Feeds also need a safe browsing level.

### Per-Page Conditions

| Page                  | Additional Conditions                                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Image Detail          | If `image.poi`, `image.minor`, or collection `hideAds`: our sidebar and the bottom ad are hidden, and on .com the page pushes `no_ad: true` so Sparteo places none of its own formats |
| Model Version Details | Sidebar hidden if `model.poi`                                                                                                                                                         |
| Masonry Grid          | Only if `adsEnabled && safeBrowsingLevel && withAds` prop, and on .red only on mobile                                                                                                 |

---

## Placements

Call sites render one component per placement (`AdPlacements.tsx`). On .com each renders
`SparteoPlacement`: an empty box that reserves the placement's height and carries a fixed class.
Sparteo finds the box by class and inserts the ad itself; we render nothing inside it. On .red each
renders the direct unit (`AdUnitFactory.tsx`).

| Component    | .com class        | .red unit     |
| ------------ | ----------------- | ------------- |
| `AdBanner`   | `civ-p-banner`    | `top`         |
| `AdSideTall` | `civ-p-side-tall` | `side_1`      |
| `AdSide`     | `civ-p-side`      | `side_2`      |
| `AdFeed`     | `civ-p-feed`      | `incontent_1` |

Every .com placement also carries `civ-p`. The class names are configured on Sparteo's side, so a
rename stops ads filling there. An unfilled placement keeps its reserved height. The .com box is
tinted (gray-1 / dark-6) so a smaller ad in a larger slot doesn't leave a bare gap; pass
`background` to match the surrounding section instead. `AdSideTallComOnly` renders the `side-tall`
box on .com and nothing on .red.

### Sizes

Which sizes a placement requests, and whether it renders, follow the width of the enclosing
`ContainerProvider` (the content area beside the generation sidebar), read as a size tier: unmeasured
during server render and hydration, then re-read whenever the container crosses a tier. The reserved
height uses the same width, through container queries.

| Placement                | Mobile (0–759px)                                   | Tablet (760–1023px) | Desktop (1024px+)                            |
| ------------------------ | -------------------------------------------------- | ------------------- | -------------------------------------------- |
| **Banner**               | 320x100, 320x50, 300x250, 300x100, 300x50, 336x280 | 468x60, 728x90      | 728x90, 970x90, 970x250, 980x90              |
| **Feed**                 | 320x100, 320x50, 300x250, 300x100, 300x50          | same                | same                                         |
| **Side tall**            | —                                                  | —                   | 300x600, 300x250, 336x280 (1200px+)          |
| **Side**                 | —                                                  | —                   | 200x200, 250x250, 300x250, 336x280 (1200px+) |
| **Adhesive** (.red only) | 1x1, 320x50, 300x50                                | 8x1, 728x90         | 8x1, 728x90, 970x90, 980x90, 970x250         |
| **Sticky footer** (.com) | 320x50, 300x50                                     | 728x90              | 728x90, 970x90, 980x90                       |

---

## Placements by Page

### All Pages — AppLayout

| Placement          | Component    | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Footer ad, desktop | `FooterAd`   | Inside `AppFooter`, above its links; it stays at the viewport's bottom edge when the footer slides out. Moderator-only routes (`/moderator/*`, `/apps/review/*`) render no `AppFooter`, so no footer ad, scroll-to-top button or floating help menu there. Hidden on phones, for paid members and while the music player shows. Empty until an ad fills it. .com: Sparteo fills `.civ-p-sticky-footer`, no background, as wide as the ad up to the widest size for the container (`fitWidth`); the support-us image (ads blocked) can be closed. .red: a direct ad up to 90px tall, with a close button over its top-left corner once it registers an impression, or at once when ads are blocked |
| Footer ad, phone   | `AdhesiveAd` | Bar below the footer. .com: the same Sparteo box, no reserved space; the support-us image can be closed. .red: reserves 50px; closeable at once when ads are blocked, or after 10s if no impression registered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

### Home Page (`/home`)

| Placement           | Component  | Notes                                                       |
| ------------------- | ---------- | ----------------------------------------------------------- |
| Between home blocks | `AdBanner` | Shown at alternating positions in the home block list       |
| In-feed             | `AdFeed`   | The images or models feed below the home blocks (`showAds`) |

### Model Page (`/models/[id]`)

| Placement       | Component           | Notes                                                                                                                   |
| --------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Top banner      | `AdBanner`          | In the suggested resources section                                                                                      |
| Rail            | `AdSideTall`        | When the rail shows                                                                                                     |
| Version sidebar | `AdSideTallComOnly` | Under the download section (the review or publish controls on an unpublished version), .com only, hidden for POI models |
| Version sidebar | `AdSide`            | In version details, .red only, hidden for POI models                                                                    |

### Post Detail

| Placement      | Component      | Notes                                                                                                                          |
| -------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Left sidebar   | `AdSideTall`   | When the page's scroll area is at least 600px tall                                                                             |
| Right sidebar  | `AdSide`       | When the page's scroll area is over 900px tall                                                                                 |
| Between images | `AdPostBanner` | .red only (on .com Sparteo uses only sticky formats on post pages). After every 3rd image, max-width 760px, no reserved height |

### Image Detail (`/images/[id]`)

| Placement     | Component             | Notes                                                                                                                                                                                                                                                                                                                            |
| ------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Right sidebar | `AdSide`              | Hidden if POI, minor, or collection `hideAds`                                                                                                                                                                                                                                                                                    |
| Bottom ad     | `ImageDetailFooterAd` | Off mobile devices, under the image column so the sidebar keeps its height. Both domains; reserves its height; closeable only when ads are blocked. .com: Sparteo `sticky-footer`; .red: direct bar. Mobile devices: `AdhesiveAd` under everything. Neither for paid members, while the music player shows or on moderator pages |

### Feeds (masonry grids)

| Placement | Component | Notes                                            |
| --------- | --------- | ------------------------------------------------ |
| In-feed   | `AdFeed`  | Density varies by column count (every 5–9 items) |

Feeds with ads: `/home`, `/images`, `/models`, `/posts`, `/videos`, `/tag/[tagname]`, `/tools/[slug]`,
`/search/images`, `/search/models`, and the model and 3D model galleries.

### Image Generation Queue

| Placement     | Component   | Notes                                             |
| ------------- | ----------- | ------------------------------------------------- |
| Between items | `KontextAd` | AI contextual ads, feature-flagged (`kontextAds`) |

---

## Civitai Ad Fallback Mapping

On .red, the Civitai ad system serves every unit, mapped as:

| Unit          | Civitai Placement |
| ------------- | ----------------- |
| `incontent_1` | `feed`            |
| `side_1`      | `side_sky`        |
| `side_2`      | `side`            |
| `top`         | `banner`          |
| `adhesive`    | `footer`          |

---

## Impression Tracking

- Direct (`.red`) ads fire `civitai-custom-ad-impression` events, which only make the desktop footer ad closeable
- Sparteo impressions are not tracked, and ad views earn no Blue Buzz: Sparteo renders Prebid creatives in its own iframes, not GPT slots, so GPT's `impressionViewable` misses them

## Key Files

| File                                              | Purpose                                                                                |
| ------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `src/components/Ads/ad-state.ts`                  | The rules: which tags load and whether placements render                               |
| `src/components/Ads/AdsProvider.tsx`              | Global config, Google's consent tag, Sparteo tag and page variables                    |
| `src/components/Ads/AdUnit.tsx`                   | Ad unit definitions & sizes                                                            |
| `src/components/Ads/AdPlacements.tsx`             | Placement components (.com Sparteo / .red direct)                                      |
| `src/components/Ads/Sparteo/SparteoPlacement.tsx` | .com placement boxes and their classes                                                 |
| `src/components/Ads/ad-frame.tsx`                 | Reserved height, width cap, blocked fallback, Remove ads link                          |
| `src/components/Ads/AdUnitFactory.tsx`            | Direct (.red) units                                                                    |
| `src/components/Ads/AdhesiveAd.tsx`               | Footer ads: desktop `FooterAd`, phone `AdhesiveAd`, image detail `ImageDetailFooterAd` |
| `src/components/Ads/Kontext/KontextAd.tsx`        | AI contextual ads                                                                      |
| `src/components/Ads/ads.utils.ts`                 | Feed ad density logic                                                                  |
