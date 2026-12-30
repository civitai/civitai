# Feature documentation

Feature docs live in `docs/features/`. Check whether one exists before implementing a feature.

Operational runbooks, security reviews, incident handoffs and content-policy records do not belong in `docs/`: this repo is public. See the Security section of root CLAUDE.md.

## Core systems

| System | Documentation |
|--------|--------------|
| Image Resources | [docs/features/image-resources.md](image-resources.md) |
| NSFW Filtering | [docs/features/nsfw-filtering.md](nsfw-filtering.md) |
| Image Rating and Visibility | [docs/features/image-rating.md](image-rating.md) |
| Holiday Tree Farm (December event) | [docs/features/holiday-tree-farm.md](holiday-tree-farm.md) |
| Version showcase (per-site carousel, community images, covers) | [docs/features/version-showcase.md](version-showcase.md) |
| Text Scan (LLM moderation of user text) | [docs/features/text-scan.md](text-scan.md) |
| CivBot (site assistant: capability switches, knowledge and personas) | [docs/features/civbot.md](civbot.md) |
| Moderator app: Model Flags (appeals, flagged, file matches) | [docs/features/moderator-model-flags.md](moderator-model-flags.md) |
| CSAM text holds queue (moderator app) | [docs/features/text-scan-csam-holds.md](text-scan-csam-holds.md) |
| Pending deletes (deletes a child-safety case keeps) | [docs/features/pending-deletes.md](pending-deletes.md) |
| Model rule matches queue (moderator app) | [docs/features/text-scan.md](text-scan.md) |
| Minor detection review mode | [docs/features/minor-detection-review.md](minor-detection-review.md) |
| Label store (every moderation judgement, for training) | [docs/features/label-store.md](label-store.md) |
| Knights in-game inquisitor queue (moderators confirm skill checks) | [docs/features/knights-inquisitor.md](knights-inquisitor.md) |
| Knights image reports (Report instead of a Blocked rating) | [docs/features/knights-image-reports.md](knights-image-reports.md) |
| Knights "What's new" (launch dialog and per-feature entries) | [docs/features/knights-whats-new.md](knights-whats-new.md) |
| Edit LoRA training (Training Studio before/after pairs) | [docs/features/edit-lora-training.md](edit-lora-training.md) |
| Rating Disputes | [docs/features/rating-dispute.md](rating-dispute.md) |
| Buzz Accounts | [docs/features/buzz-accounts.md](buzz-accounts.md) |
| App Blocks delegate mint (agent access to one app) | [docs/features/app-blocks-delegate-mint.md](app-blocks-delegate-mint.md) |
| Monetization rules (paid access / fees / donation goals) | [docs/features/monetization-rules.md](monetization-rules.md) |
| Model gift links (free claims of gated versions) | [docs/features/model-gift-links.md](model-gift-links.md) |
| Weights lock (generation-only model versions) | [docs/features/weights-lock.md](weights-lock.md) |
| Usage limits: adding a new limit (registry, 429, /me/limits) | [docs/features/usage-limits.md](usage-limits.md) |
| Comped membership gifts (moderator, no charge) | [docs/features/membership-gift-comps.md](membership-gift-comps.md) |
| Notifications | [docs/features/notifications.md](notifications.md) |
| Message as Civitai Moderation (shared moderator chat account) | [docs/features/message-as-civitai.md](message-as-civitai.md) |
| Memorialized profiles (accounts of creators who have died) | [docs/features/memorialized-profiles.md](memorialized-profiles.md) |
| Web Push (browser push notifications) | [docs/features/web-push.md](web-push.md) |
| Metrics/Analytics | [docs/features/entity-metrics.md](entity-metrics.md) |
| Creator engagement API (`GET /api/v1/creator/engagement`) | [docs/features/creator-engagement-api.md](creator-engagement-api.md) |
| Feed Impressions | [docs/features/feed-impressions.md](feed-impressions.md) |
| Feed Events | [docs/features/feed-events.md](feed-events.md) |
| Semantic image search page (`/search/semantic`) | [docs/features/semantic-image-search-page.md](semantic-image-search-page.md) |
| Bitwise Flags | [docs/features/bitwise-flags.md](bitwise-flags.md) |
| Civitai LLM Client | [docs/features/civitai-llm-client.md](civitai-llm-client.md) |
| Challenge Platform | [docs/features/challenge-platform.md](challenge-platform.md) |
| Civitai Link | [docs/features/civitai-link.md](civitai-link.md) |
| App Store sub-listings (items inside an app as store cards) | [docs/features/app-store-sub-listings.md](app-store-sub-listings.md) |
| Generator model onboarding (new ecosystem / model / version) | [docs/features/generator-model-onboarding.md](generator-model-onboarding.md) |
| Turbo LoRAs and the Turbo picker (superseded by sampling modes: `docs/catalogue-integration-plan.md` steps 1–3) | [docs/features/recommended-generation-settings.md](recommended-generation-settings.md) |
| Batch post scheduling and the post planner                   | [docs/features/batch-post-scheduling.md](batch-post-scheduling.md)           |
| Article scheduling                                           | [docs/features/article-scheduling.md](article-scheduling.md)                 |
| Official articles (`isOfficial`, the Civitai Official tag)   | [docs/features/official-articles.md](official-articles.md)                   |
| Writer leaderboards (four article boards)                    | [docs/features/writer-leaderboards.md](writer-leaderboards.md)               |
| Avatar Gen (portrait to stylised avatar workflow)            | [docs/features/avatar-gen.md](avatar-gen.md)                                 |
| Account settings deep links (`?setting=`)                    | [docs/features/account-settings-links.md](account-settings-links.md)         |
| Storylines (branching stories told in posts) | [docs/features/storylines.md](storylines.md) |
| Music (songs, global player, song detail view) | [docs/features/music.md](music.md) |
| Model civitai.com face (separate .com title, description and cover) | [docs/features/model-com-face.md](model-com-face.md) |
| Semantic image search (image vectors in Qdrant, kept in sync by CDC) | [docs/features/semantic-image-search.md](semantic-image-search.md) |
| Semantic model search (model vectors in Qdrant for the search service) | [docs/features/semantic-model-search.md](semantic-model-search.md) |
| Models landing (Spotlight hero and shelves above the /models feed) | [docs/features/models-landing.md](models-landing.md) |
| Semantic video search (video vectors in Qdrant, the `video` content domain) | [docs/features/semantic-video-search.md](semantic-video-search.md) |
| Seamless video loop (gapless looping in the image detail view) | [docs/features/seamless-video-loop.md](seamless-video-loop.md) |
| Service Requests page: link sellers to Incoming requests | [docs/features/service-requests-seller-link.md](service-requests-seller-link.md) |
| Creator Services: deal file retention (30/90 days, holds, purge record) | [docs/features/service-deal-file-retention.md](service-deal-file-retention.md) |
