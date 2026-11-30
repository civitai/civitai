# Ad Placements & Configuration

## Ad Providers

| Provider            | Purpose                                                                                                                                                                                                                                                                                                                                                                                            | Script                                                        |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Sparteo             | Primary programmatic ads (.com). The consent prompt is Google's CMP (Privacy & messaging), loaded in `AdsProvider.tsx`. The tag loads alongside it, as Sparteo asks: where its config says GDPR applies, the tag holds bidding until the CMP answers (up to 10s, or 10 min while the message is on screen), then proceeds with whatever consent it has, passing the consent string to its Prebid build. The tag never loads on a gated page, and a gated page reached by client-side navigation after it loaded reloads without it; per-page hides (POI, minor, `hideAds`, NSFW model) only remove our own slot divs. Page `_vars` (`page_type`) are read after the tag's first second only in its SPA (dynamic) mode, enabled on Sparteo's side | `www.flashb.id/universal/<site id>.js` (in `AdsProvider.tsx`) |
| Civitai Ads         | Direct ads on .red (`CivitaiAdUnit`)                                                                                                                                                                                                                                                                                                                                                               | `advertising.civitai.com/api/v1/serve`                        |
| Kontext (Megabrain) | AI-powered contextual ads                                                                                                                                                                                                                                                                                                                                                                          | `server.megabrain.co/sdk/js`                                  |

## Global Ad Enable/Disable Logic

Ads are enabled when **all** of the following are true:

- Not in dev mode (`isDev === false`)
- `features.isGreen` is OFF
- `features.isBlue` is ON
- User allows ads OR is not a member
- Current URL is not in the blocked list
- Current page path does not end with `/edit`

### Blocked URLs

- `/collections/6503138`
- `/collections/7514194`
- `/collections/7514211`
- `/moderator`
- Any page ending in `/edit`

### NSFW Handling

When the browsing level is not "safe", third-party ads are replaced with Civitai's own ad system, which respects content browsing levels.

### Per-Page Conditions

| Page                  | Additional Conditions                                                  |
| --------------------- | ---------------------------------------------------------------------- |
| Image Detail          | Hidden if `image.poi`, `image.minor`, or `collection.metadata.hideAds` |
| Model Version Details | Hidden if `model.nsfw` or `model.poi`                                  |
| Masonry Grid          | Only if `adsEnabled && safeBrowsingLevel && withAds` prop              |

---

## Ad Units

### Units

Each slot renders a `<div data-actirise-slot="<unit>">`. Sparteo fills it when a slot of that name is
configured on its platform, so these names are the slot names there:

```
incontent_1, side_1, side_2, side_3, top, adhesive
```

### Unit Sizes

| Unit            | Mobile (0–759px)                                   | Tablet (760–1023px) | Desktop (1024px+)                                     |
| --------------- | -------------------------------------------------- | ------------------- | ----------------------------------------------------- |
| **Top**         | 320x100, 320x50, 300x250, 300x100, 300x50, 336x280 | 468x60, 728x90      | 728x90, 970x90, 970x250, 980x90                       |
| **Incontent_1** | 320x100, 320x50, 300x250, 300x100, 300x50          | —                   | —                                                     |
| **Side_1**      | —                                                  | —                   | 120x600, 160x600, 300x600, 300x250, 336x280 (1200px+) |
| **Side_2**      | —                                                  | —                   | 200x200, 250x250, 300x250, 336x280 (1200px+)          |
| **Side_3**      | —                                                  | —                   | 200x200, 250x250, 300x250, 336x280                    |
| **Adhesive**    | 1x1, 320x50, 300x50                                | 8x1, 728x90         | 8x1, 728x90, 970x90, 980x90, 970x250                  |

---

## Placements by Page

### All Pages — AppLayout

| Placement     | Component    | Notes                                          |
| ------------- | ------------ | ---------------------------------------------- |
| Sticky footer | `AdhesiveAd` | Bottom of viewport; closeable at once when ads are blocked, otherwise after 10s, or sooner on desktop when a direct (.red) ad registers an impression |

### Home Page (`/home`)

| Placement           | Component           | Notes                                                 |
| ------------------- | ------------------- | ----------------------------------------------------- |
| Between home blocks | `AdUnitTop`         | Shown at alternating positions in the home block list |
| In-feed             | `AdUnitIncontent_1` | Via `showAds` on `ImagesInfinite`                     |

### Model Page (`/models/[id]`)

| Placement  | Component      | Notes                                 |
| ---------- | -------------- | ------------------------------------- |
| Top banner | `AdUnitTop`    | In the suggested resources section    |
| Sidebar    | `AdUnitSide_2` | Only when `!model.nsfw && !model.poi` |

### Post Detail

| Placement     | Component         | Notes                   |
| ------------- | ----------------- | ----------------------- |
| Left sidebar  | `AdUnitSide_1`    | Respects browsing level |
| Right sidebar | `AdUnitSide_2`    | Respects browsing level |

### Post Images

| Placement      | Component   | Notes                                  |
| -------------- | ----------- | -------------------------------------- |
| Between images | `AdUnitTop` | After every 3rd image, max-width 760px |

### Image Detail (`/images/[id]`)

| Placement       | Component      | Notes                                         |
| --------------- | -------------- | --------------------------------------------- |
| Right sidebar   | `AdUnitSide_2` | Hidden if POI, minor, or collection `hideAds` |
| Bottom adhesive | `AdhesiveAd`   | Not closeable, preserves layout               |

### Masonry Grid (Feed pages)

| Placement | Component           | Notes                                            |
| --------- | ------------------- | ------------------------------------------------ |
| In-feed   | `AdUnitIncontent_1` | Density varies by column count (every 5–9 items) |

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
| `side_3`      | `side`            |
| `top`         | `banner`          |
| `adhesive`    | `footer`          |

---

## Impression Tracking

- Direct (`.red`) ads fire `civitai-custom-ad-impression` events, which only make the sticky footer closeable
- Sparteo impressions are not tracked, and ad views earn no Blue Buzz: Sparteo renders Prebid creatives in its own iframes, not GPT slots, so GPT's `impressionViewable` misses them

## Key Files

| File                                       | Purpose                                                        |
| ------------------------------------------ | -------------------------------------------------------------- |
| `src/components/Ads/AdsProvider.tsx`       | Global config, Google's consent tag, Sparteo tag and page variables |
| `src/components/Ads/AdUnit.tsx`            | Ad unit definitions & sizes                                    |
| `src/components/Ads/AdUnitFactory.tsx`     | Render logic & Civitai fallback                                |
| `src/components/Ads/AdhesiveAd.tsx`        | Sticky footer ad                                               |
| `src/components/Ads/Kontext/KontextAd.tsx` | AI contextual ads                                              |
| `src/components/Ads/ads.utils.ts`          | Feed ad density logic                                          |
