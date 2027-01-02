import { describe, expect, it } from 'vitest';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import {
  buildRumExperimentAttributes,
  RUM_EXPERIMENT_ATTR_PREFIX,
  RUM_EXPERIMENT_FLAGS,
} from '~/utils/faro/experimentFlags';

describe('buildRumExperimentAttributes', () => {
  it('emits "true"/"false" cohorts for a curated flag (the off cohort must be queryable too)', () => {
    expect(buildRumExperimentAttributes({ genTabDeferView: true }).exp_gen_tab_defer_view).toBe(
      'true'
    );
    expect(buildRumExperimentAttributes({ genTabDeferView: false }).exp_gen_tab_defer_view).toBe(
      'false'
    );
  });

  it('carries the model-page deferral cohort under its exact Loki field name', () => {
    // A wire string: RUM queries match `session_attr_exp_model_page_defer_below_fold`.
    expect(
      buildRumExperimentAttributes({ modelPageDeferBelowFold: true })
        .exp_model_page_defer_below_fold
    ).toBe('true');
    expect(buildRumExperimentAttributes({}).exp_model_page_defer_below_fold).toBe('false');
  });

  it('carries both feed-go transport cohorts under their exact Loki field names', () => {
    // Wire strings: a Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport` / `session_attr_exp_feed_go_transport_model_get_all`.
    const on = buildRumExperimentAttributes({
      feedGoTransport: true,
      feedGoTransportModelGetAll: false,
    });
    expect(on.exp_feed_go_transport).toBe('true');
    expect(on.exp_feed_go_transport_model_get_all).toBe('false');
    const other = buildRumExperimentAttributes({
      feedGoTransport: false,
      feedGoTransportModelGetAll: true,
    });
    expect(other.exp_feed_go_transport).toBe('false');
    expect(other.exp_feed_go_transport_model_get_all).toBe('true');
  });

  it('carries the remix-cards transport cohort under its exact Loki field name', () => {
    // A wire string: the remix cards' Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_remix_cards`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({
      feedGoTransportRemixCards: true,
      feedGoTransport: false,
    });
    expect(on.exp_feed_go_transport_remix_cards).toBe('true');
    expect(on.exp_feed_go_transport).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransport: true });
    expect(off.exp_feed_go_transport_remix_cards).toBe('false');
  });

  it('carries the notification-counts transport cohort under its exact Loki field name', () => {
    // A wire string: the notification counts' Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_check_notifications`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({
      feedGoTransportCheckNotifications: true,
      feedGoTransportVotableTags: false,
    });
    expect(on.exp_feed_go_transport_check_notifications).toBe('true');
    expect(on.exp_feed_go_transport_votable_tags).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportVotableTags: true });
    expect(off.exp_feed_go_transport_check_notifications).toBe('false');
  });

  it('carries the image-tags transport cohort under its exact Loki field name', () => {
    // A wire string: the image tags' Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_votable_tags`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({
      feedGoTransportVotableTags: true,
      feedGoTransportStickerPlacements: false,
    });
    expect(on.exp_feed_go_transport_votable_tags).toBe('true');
    expect(on.exp_feed_go_transport_sticker_placements).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportStickerPlacements: true });
    expect(off.exp_feed_go_transport_votable_tags).toBe('false');
  });

  it('carries the sticker-overlay transport cohort under its exact Loki field name', () => {
    // A wire string: the sticker overlays' Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_sticker_placements`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({
      feedGoTransportStickerPlacements: true,
      feedGoTransportActiveSales: false,
    });
    expect(on.exp_feed_go_transport_sticker_placements).toBe('true');
    expect(on.exp_feed_go_transport_active_sales).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportActiveSales: true });
    expect(off.exp_feed_go_transport_sticker_placements).toBe('false');
  });

  it('carries the three page-chrome transport cohorts under their exact Loki field names', () => {
    // Wire strings: each chrome procedure's Go-vs-Node RUM comparison splits on its own
    // `session_attr_exp_feed_go_transport_<name>`. Each flag is independent of the other two.
    const live = buildRumExperimentAttributes({ feedGoTransportLiveNow: true });
    expect(live.exp_feed_go_transport_live_now).toBe('true');
    expect(live.exp_feed_go_transport_site_status).toBe('false');
    expect(live.exp_feed_go_transport_bug_latest).toBe('false');
    const status = buildRumExperimentAttributes({ feedGoTransportSiteStatus: true });
    expect(status.exp_feed_go_transport_live_now).toBe('false');
    expect(status.exp_feed_go_transport_site_status).toBe('true');
    expect(status.exp_feed_go_transport_bug_latest).toBe('false');
    const bug = buildRumExperimentAttributes({ feedGoTransportBugLatest: true });
    expect(bug.exp_feed_go_transport_live_now).toBe('false');
    expect(bug.exp_feed_go_transport_site_status).toBe('false');
    expect(bug.exp_feed_go_transport_bug_latest).toBe('true');
  });

  it('carries the two signed-in chrome transport cohorts under their exact Loki field names', () => {
    // Wire strings: each procedure's Go-vs-Node RUM comparison splits on its own
    // `session_attr_exp_feed_go_transport_<name>`. Each flag is independent of the other.
    const chat = buildRumExperimentAttributes({ feedGoTransportChatUnreadCount: true });
    expect(chat.exp_feed_go_transport_chat_unread_count).toBe('true');
    expect(chat.exp_feed_go_transport_dismissed_announcements).toBe('false');
    const dismissed = buildRumExperimentAttributes({ feedGoTransportDismissedAnnouncements: true });
    expect(dismissed.exp_feed_go_transport_chat_unread_count).toBe('false');
    expect(dismissed.exp_feed_go_transport_dismissed_announcements).toBe('true');
  });

  it('carries the free-standing and search-hydration transport cohorts under their exact Loki field names', () => {
    // Wire strings: each procedure's Go-vs-Node RUM comparison splits on its own
    // `session_attr_exp_feed_go_transport_<name>`. Each flag is independent of the other.
    const free = buildRumExperimentAttributes({ feedGoTransportFreeStanding: true });
    expect(free.exp_feed_go_transport_free_standing).toBe('true');
    expect(free.exp_feed_go_transport_search_hydration).toBe('false');
    const hyd = buildRumExperimentAttributes({ feedGoTransportSearchHydration: true });
    expect(hyd.exp_feed_go_transport_free_standing).toBe('false');
    expect(hyd.exp_feed_go_transport_search_hydration).toBe('true');
  });

  it('carries the entity-collaborators and auctions transport cohorts under their exact Loki field names', () => {
    // Wire strings: each procedure's Go-vs-Node RUM comparison splits on its own
    // `session_attr_exp_feed_go_transport_<name>`. Each flag is independent of the other.
    const collab = buildRumExperimentAttributes({ feedGoTransportEntityCollaborators: true });
    expect(collab.exp_feed_go_transport_entity_collaborators).toBe('true');
    expect(collab.exp_feed_go_transport_auctions).toBe('false');
    const auctions = buildRumExperimentAttributes({ feedGoTransportAuctions: true });
    expect(auctions.exp_feed_go_transport_entity_collaborators).toBe('false');
    expect(auctions.exp_feed_go_transport_auctions).toBe('true');
  });

  it('carries the followed-announcements and contest-details transport cohorts under their exact Loki field names', () => {
    // Wire strings: each procedure's Go-vs-Node RUM comparison splits on its own
    // `session_attr_exp_feed_go_transport_<name>`. Each flag is independent of the other.
    const followed = buildRumExperimentAttributes({ feedGoTransportFollowedAnnouncements: true });
    expect(followed.exp_feed_go_transport_followed_announcements).toBe('true');
    expect(followed.exp_feed_go_transport_contest_details).toBe('false');
    const contest = buildRumExperimentAttributes({ feedGoTransportContestDetails: true });
    expect(contest.exp_feed_go_transport_followed_announcements).toBe('false');
    expect(contest.exp_feed_go_transport_contest_details).toBe('true');
  });

  it('carries the Suggested Resources transport cohort under its exact Loki field name', () => {
    // A wire string: model.getAssociatedResourcesCardData's Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_model_associated`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({ feedGoTransportModelAssociated: true });
    expect(on.exp_feed_go_transport_model_associated).toBe('true');
    expect(on.exp_feed_go_transport_model_get_all).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportModelGetAll: true });
    expect(off.exp_feed_go_transport_model_associated).toBe('false');
  });

  it('carries the generation-data transport cohort under its exact Loki field name', () => {
    // A wire string: the generation data's Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_generation_data`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({
      feedGoTransportGenerationData: true,
      feedGoTransportDonationGoal: false,
    });
    expect(on.exp_feed_go_transport_generation_data).toBe('true');
    expect(on.exp_feed_go_transport_donation_goal).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportDonationGoal: true });
    expect(off.exp_feed_go_transport_generation_data).toBe('false');
    expect(off.exp_feed_go_transport_donation_goal).toBe('true');
  });

  it('carries the donation-goal transport cohort under its exact Loki field name', () => {
    // A wire string: the donation goal's Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_donation_goal`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({
      feedGoTransportDonationGoal: true,
      feedGoTransportActiveSales: false,
    });
    expect(on.exp_feed_go_transport_donation_goal).toBe('true');
    expect(on.exp_feed_go_transport_active_sales).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportActiveSales: true });
    expect(off.exp_feed_go_transport_donation_goal).toBe('false');
  });

  it('carries the storyline-pill transport cohort under its exact Loki field name', () => {
    // A wire string: the storyline pills' Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_storyline_posts`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({
      feedGoTransportStorylinePosts: true,
      feedGoTransportActiveSales: false,
    });
    expect(on.exp_feed_go_transport_storyline_posts).toBe('true');
    expect(on.exp_feed_go_transport_active_sales).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportActiveSales: true });
    expect(off.exp_feed_go_transport_storyline_posts).toBe('false');
  });

  it('carries the engaged-model transport cohort under its exact Loki field name', () => {
    // A wire string: the engaged-model membership's Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_engaged_models`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({
      feedGoTransportEngagedModels: true,
      feedGoTransportActiveSales: false,
    });
    expect(on.exp_feed_go_transport_engaged_models).toBe('true');
    expect(on.exp_feed_go_transport_active_sales).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportActiveSales: true });
    expect(off.exp_feed_go_transport_engaged_models).toBe('false');
  });

  it('carries the sticker-space transport cohort under its exact Loki field name', () => {
    // A wire string: the sticker space's Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_placement_space`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({
      feedGoTransportPlacementSpace: true,
      feedGoTransportActiveSales: false,
    });
    expect(on.exp_feed_go_transport_placement_space).toBe('true');
    expect(on.exp_feed_go_transport_active_sales).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportActiveSales: true });
    expect(off.exp_feed_go_transport_placement_space).toBe('false');
  });

  it('carries the Go-transport batch cohort under its exact Loki field name', () => {
    // A wire string: the batched-vs-unbatched Go-transport RUM comparison splits on
    // `session_attr_exp_feed_go_transport_batch`. Its own flag, independent of the transport flags.
    const on = buildRumExperimentAttributes({
      feedGoTransportBatch: true,
      feedGoTransportPlacementSpace: false,
    });
    expect(on.exp_feed_go_transport_batch).toBe('true');
    expect(on.exp_feed_go_transport_placement_space).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportPlacementSpace: true });
    expect(off.exp_feed_go_transport_batch).toBe('false');
  });

  it('carries the sale-badge transport cohort under its exact Loki field name', () => {
    // A wire string: the sale badges' Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_active_sales`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({
      feedGoTransportActiveSales: true,
      feedGoTransportUserCreator: false,
    });
    expect(on.exp_feed_go_transport_active_sales).toBe('true');
    expect(on.exp_feed_go_transport_user_creator).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportUserCreator: true });
    expect(off.exp_feed_go_transport_active_sales).toBe('false');
  });

  it('carries the creator-card transport cohort under its exact Loki field name', () => {
    // A wire string: the creator card's Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_user_creator`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({
      feedGoTransportUserCreator: true,
      feedGoTransportCommentSection: false,
    });
    expect(on.exp_feed_go_transport_user_creator).toBe('true');
    expect(on.exp_feed_go_transport_comment_section).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportCommentSection: true });
    expect(off.exp_feed_go_transport_user_creator).toBe('false');
  });

  it('carries the remix-visibility transport cohort under its exact Loki field name', () => {
    // A wire string: the remix gallery visibility's Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_remix_visibility`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({
      feedGoTransportRemixVisibility: true,
      feedGoTransportRemixCards: false,
    });
    expect(on.exp_feed_go_transport_remix_visibility).toBe('true');
    expect(on.exp_feed_go_transport_remix_cards).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportRemixCards: true });
    expect(off.exp_feed_go_transport_remix_visibility).toBe('false');
  });

  it('carries the comment-section transport cohort under its exact Loki field name', () => {
    // A wire string: the comment section's Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_comment_section`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({
      feedGoTransportCommentSection: true,
      feedGoTransportResourceSelect: false,
    });
    expect(on.exp_feed_go_transport_comment_section).toBe('true');
    expect(on.exp_feed_go_transport_resource_select).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportResourceSelect: true });
    expect(off.exp_feed_go_transport_comment_section).toBe('false');
  });

  it('carries the resource-picker transport cohort under its exact Loki field name', () => {
    // A wire string: the resource picker's Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_resource_select`. Its own flag, independent of the others.
    const on = buildRumExperimentAttributes({
      feedGoTransportResourceSelect: true,
      feedGoTransportRemixCards: false,
    });
    expect(on.exp_feed_go_transport_resource_select).toBe('true');
    expect(on.exp_feed_go_transport_remix_cards).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransportRemixCards: true });
    expect(off.exp_feed_go_transport_resource_select).toBe('false');
  });

  it('carries the image.getInfinite transport cohort under its exact Loki field name', () => {
    // A wire string: the image.getInfinite Go-vs-Node RUM comparison splits on
    // `session_attr_exp_feed_go_transport_infinite`. Its own flag, independent of the other two.
    const on = buildRumExperimentAttributes({
      feedGoTransport: false,
      feedGoTransportModelGetAll: false,
      feedGoTransportInfinite: true,
    });
    expect(on.exp_feed_go_transport_infinite).toBe('true');
    expect(on.exp_feed_go_transport).toBe('false');
    expect(on.exp_feed_go_transport_model_get_all).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransport: true });
    expect(off.exp_feed_go_transport_infinite).toBe('false');
  });

  it('carries the client shadow-compare cohort under its exact Loki field name', () => {
    // A wire string: the shadow cohort's own cost is read by splitting on
    // `session_attr_exp_client_shadow_compare`.
    const on = buildRumExperimentAttributes({ clientShadowCompare: true, feedGoTransport: false });
    expect(on.exp_client_shadow_compare).toBe('true');
    expect(on.exp_feed_go_transport).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransport: true });
    expect(off.exp_client_shadow_compare).toBe('false');
  });

  it('carries the /models landing-seed cohort under its exact Loki field name', () => {
    // A wire string: /models LCP is split flag-on vs flag-off on
    // `session_attr_exp_models_landing_seed`.
    const on = buildRumExperimentAttributes({ modelsLandingSeed: true, feedGoTransport: false });
    expect(on.exp_models_landing_seed).toBe('true');
    expect(on.exp_feed_go_transport).toBe('false');
    const off = buildRumExperimentAttributes({ feedGoTransport: true });
    expect(off.exp_models_landing_seed).toBe('false');
  });

  it('carries the /models shelves cohort the seed depends on, independently of the seed flag', () => {
    // Seeding needs modelsLanding as well as modelsLandingSeed; the shelves marker lets the A/B
    // drop seed-flag-on sessions that never get shelves.
    const seedOnly = buildRumExperimentAttributes({
      modelsLandingSeed: true,
      modelsLanding: false,
    });
    expect(seedOnly.exp_models_landing_seed).toBe('true');
    expect(seedOnly.exp_models_landing).toBe('false');
    const shelvesOnly = buildRumExperimentAttributes({ modelsLanding: true });
    expect(shelvesOnly.exp_models_landing).toBe('true');
    expect(shelvesOnly.exp_models_landing_seed).toBe('false');
  });

  it('carries the /generate editor touch-hold cohort under its exact Loki field name', () => {
    // A wire string: the /generate CLS and tap-retry A/B splits on
    // `session_attr_exp_generate_editor_touch_hold`.
    const on = buildRumExperimentAttributes({
      generateEditorTouchHold: true,
      genTabDeferView: false,
    });
    expect(on.exp_generate_editor_touch_hold).toBe('true');
    expect(on.exp_gen_tab_defer_view).toBe('false');
    const off = buildRumExperimentAttributes({ genTabDeferView: true });
    expect(off.exp_generate_editor_touch_hold).toBe('false');
  });

  it('carries the /generate early queue cohort under its exact Loki field name', () => {
    // A wire string: the /generate LCP A/B splits on `session_attr_exp_generator_queue_early`.
    const on = buildRumExperimentAttributes({
      generatorQueueEarly: true,
      generateEditorTouchHold: false,
    });
    expect(on.exp_generator_queue_early).toBe('true');
    expect(on.exp_generate_editor_touch_hold).toBe('false');
    const off = buildRumExperimentAttributes({ generateEditorTouchHold: true });
    expect(off.exp_generator_queue_early).toBe('false');
  });

  it('carries the /generate queue image preload cohort under its exact Loki field name', () => {
    // A wire string: the /generate LCP A/B splits on
    // `session_attr_exp_generator_queue_image_preload`.
    const on = buildRumExperimentAttributes({
      generatorQueueImagePreload: true,
      generatorQueueEarly: false,
    });
    expect(on.exp_generator_queue_image_preload).toBe('true');
    expect(on.exp_generator_queue_early).toBe('false');
    const off = buildRumExperimentAttributes({ generatorQueueEarly: true });
    expect(off.exp_generator_queue_image_preload).toBe('false');
  });

  it('carries the /generate placeholder aspect cohort under its exact Loki field name', () => {
    // A wire string: the /generate CLS A/B splits on `session_attr_exp_generator_placeholder_aspect`.
    const on = buildRumExperimentAttributes({
      generatorPlaceholderAspect: true,
      generatorQueueEarly: false,
    });
    expect(on.exp_generator_placeholder_aspect).toBe('true');
    expect(on.exp_generator_queue_early).toBe('false');
    const off = buildRumExperimentAttributes({ generatorQueueEarly: true });
    expect(off.exp_generator_placeholder_aspect).toBe('false');
  });

  it('carries the /search deferred avatar hydration cohort under its exact Loki field name', () => {
    // A wire string: the /search LCP A/B splits on `session_attr_exp_search_defer_avatar_hydration`.
    const on = buildRumExperimentAttributes({
      searchDeferAvatarHydration: true,
      genTabDeferView: false,
    });
    expect(on.exp_search_defer_avatar_hydration).toBe('true');
    expect(on.exp_gen_tab_defer_view).toBe('false');
    const off = buildRumExperimentAttributes({ genTabDeferView: true });
    expect(off.exp_search_defer_avatar_hydration).toBe('false');
  });

  it('carries the profile Joined-date cohort under its exact Loki field name', () => {
    // A wire string: the /user LCP A/B splits on
    // `session_attr_exp_profile_joined_date_hydration_safe`.
    const on = buildRumExperimentAttributes({
      profileJoinedDateHydrationSafe: true,
      genTabDeferView: false,
    });
    expect(on.exp_profile_joined_date_hydration_safe).toBe('true');
    expect(on.exp_gen_tab_defer_view).toBe('false');
    const off = buildRumExperimentAttributes({ genTabDeferView: true });
    expect(off.exp_profile_joined_date_hydration_safe).toBe('false');
  });

  it('carries the profile layout seed cohort under its exact Loki field name', () => {
    // A wire string: the /user CLS A/B splits on `session_attr_exp_profile_ua_layout_seed`.
    const on = buildRumExperimentAttributes({ profileUaLayoutSeed: true, genTabDeferView: false });
    expect(on.exp_profile_ua_layout_seed).toBe('true');
    expect(on.exp_gen_tab_defer_view).toBe('false');
    const off = buildRumExperimentAttributes({ genTabDeferView: true });
    expect(off.exp_profile_ua_layout_seed).toBe('false');
  });

  it('treats a missing flag as off ("false"), never undefined/absent', () => {
    const attrs = buildRumExperimentAttributes({});
    expect(attrs.exp_gen_tab_defer_view).toBe('false');
  });

  it('only emits allowlisted flags — never leaks a non-curated flag onto beacons', () => {
    // A truthy flag that is NOT in the curated allowlist must not appear as any attribute.
    const features = {
      genTabDeferView: true,
      // Not in RUM_EXPERIMENT_FLAGS — must be dropped (cardinality/PII/noise guard).
      isModerator: true,
      redBrowsingLevel: true,
    } as unknown as Partial<FeatureAccess>;
    const attrs = buildRumExperimentAttributes(features);

    const emittedKeys = Object.keys(attrs);
    // Exactly the curated set, nothing else.
    expect(emittedKeys.sort()).toEqual(RUM_EXPERIMENT_FLAGS.map((f) => f.attr).sort());
    expect(emittedKeys).not.toContain('isModerator');
    expect(emittedKeys).not.toContain('redBrowsingLevel');
    // No emitted key escapes the exp_ prefix.
    for (const key of emittedKeys) {
      expect(key.startsWith(RUM_EXPERIMENT_ATTR_PREFIX)).toBe(true);
    }
  });
});
