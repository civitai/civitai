import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assertCatalogSanity, assessCoverage, compareSchemaToCatalog } from '../compare';
import { countOwningRelationLines, parsePrismaSchema } from '../parse-prisma-schema';
import type { DbCatalog, DriftKind } from '../types';

/**
 * Reproduce the documented findings against a real catalog.
 *
 * `catalog-production-2026-08-03.json` is a point-in-time capture of the production
 * database's constraint catalogs — table names, column names and nullability, foreign-key
 * column tuples, unique-index column tuples. Schema metadata only: no row data, no
 * connection details, nothing about where the database runs.
 *
 * Two things it does NOT carry, both because it predates them:
 *   - `onDelete` / `onUpdate` are null, so every referential action reads "not comparable"
 *     rather than "clean". The differ counts those separately for exactly this reason.
 *   - constraint names are synthesised from the table and columns.
 *
 * WHY THESE ARE CONTAINMENT ASSERTIONS, NOT PINNED TOTALS. The snapshot is frozen and the
 * schema is not, so the pair decays: a field added to the schema tomorrow has no column in
 * a catalog captured today and would be reported — correctly, given these two inputs — as
 * a new missing column. Pinning the totals would therefore go red on ordinary schema work
 * while saying nothing about this tool, and a gate that reds for unrelated reasons gets
 * deleted. Naming the findings instead survives schema growth and still fails if any of
 * them stops being reported, which is the regression that matters.
 *
 * The exact totals for this schema/snapshot pair are in the README, reproducible with:
 *   pnpm --filter @civitai/db-schema drift --catalog \
 *     src/schema-drift/__tests__/fixtures/catalog-production-2026-08-03.json
 */
const here = fileURLToPath(new URL('.', import.meta.url));
const schemaSource = readFileSync(join(here, '../../../prisma/schema.full.prisma'), 'utf8');
const catalog = JSON.parse(
  readFileSync(join(here, 'fixtures/catalog-production-2026-08-03.json'), 'utf8')
) as DbCatalog;

const schema = parsePrismaSchema(schemaSource);
const report = compareSchemaToCatalog(schema, catalog);

function found(kind: DriftKind): string[] {
  return report.findings
    .filter((f) => f.kind === kind)
    .map((f) => `${f.table}.${f.columns.join('+')}`);
}

describe('production catalog snapshot (2026-08-03)', () => {
  it('is a catalog the differ could actually read', () => {
    expect(() => assertCatalogSanity(catalog)).not.toThrow();
    expect(assessCoverage(report)).toEqual([]);
  });

  it('checked the whole schema (positive control on every zero below)', () => {
    expect(report.counts.declaredRelations).toBe(countOwningRelationLines(schemaSource));
    expect(report.counts.relationsChecked).toBeGreaterThan(400);
    expect(report.counts.columnsChecked).toBeGreaterThan(2000);
    expect(report.counts.uniqueDeclarationsChecked).toBeGreaterThan(95);
  });

  it('reports no referential-action drift, because it cannot compare any', () => {
    // The distinction the counters exist to keep: this snapshot has no ON DELETE/UPDATE
    // data, so a zero here is "not measured", not "clean".
    expect(report.counts.referentialActionDrifts).toBe(0);
    expect(report.counts.referentialActionUnknown).toBeGreaterThan(370);
  });

  it('reports the three Club image relations with no foreign key', () => {
    // These are the ones the parser could not see until it learned the
    // `@relation(name: "X", …)` spelling: real, declared SetNull, and unenforced.
    expect(found('missing-foreign-key')).toEqual(
      expect.arrayContaining(['Club.coverImageId', 'Club.headerImageId', 'Club.avatarId'])
    );
  });

  it('reports the known missing foreign keys', () => {
    expect(found('missing-foreign-key')).toEqual(
      expect.arrayContaining([
        'Article.coverId',
        'ChallengeEvent.createdById',
        'DownloadHistory.modelVersionId',
        'ImageResource.imageId',
        'TagsOnImageNew.imageId',
        'User.profilePictureId',
        'UserRank.userId',
      ])
    );
    expect(found('missing-foreign-key').length).toBeGreaterThanOrEqual(37);
  });

  it('reports the nullability drift that is still outstanding', () => {
    // HISTORY, because the shape of this assertion changed for a real reason. When the
    // detector shipped, 235 of the 246 nullability findings sat on seven `*Rank` tables and
    // this test pinned exactly that. #3592 then marked those columns optional to match the
    // database, and the 235 went away — correctly. Nothing noticed, because no CI job ran
    // this package's suite; the test was red on `main` from the moment #3592 merged until
    // the packages were wired into CI. So the Rank family is now asserted at ZERO, which
    // makes this a guard on the REMEDIATION rather than on the defect.
    // POSITIVE CONTROL ON THE ZERO, and it has to be about the RANK FAMILY specifically.
    // "no Rank nullability findings" is satisfied just as well by a differ that never looks
    // at a Rank table at all — measured: making compare.ts `continue` on every model whose
    // table ends in `Rank` leaves THIS test green and reds only two neighbouring ones, which
    // is green-for-the-wrong-reason. A count of nullability findings elsewhere cannot see
    // that, because it proves the KIND is still emitted, not that these seven tables are
    // still in scope.
    //
    // So pin the family's presence using findings of a DIFFERENT kind that the same seven
    // models must still produce. If the differ stops visiting them, this goes red first.
    const rankTables = [
      'ArticleRank',
      'BountyEntryRank',
      'BountyRank',
      'ClubRank',
      'CollectionRank',
      'TagRank',
      'UserRank',
    ];
    const rankFkTables = new Set(
      report.findings
        .filter((f) => f.kind === 'missing-foreign-key' && f.table.endsWith('Rank'))
        .map((f) => f.table)
    );
    expect(rankTables.filter((t) => !rankFkTables.has(t))).toEqual([]);

    const nullability = report.findings.filter((f) => f.kind === 'nullability');
    expect(nullability.filter((f) => f.table.endsWith('Rank'))).toEqual([]);

    // Second control, on the nullability check itself: it still finds the 11 that remain, so
    // an empty Rank result cannot come from nullability detection having stopped running.
    expect(nullability.length).toBeGreaterThanOrEqual(11);
    expect(found('nullability')).toEqual(
      expect.arrayContaining([
        'ChallengeEvent.createdById',
        'Purchase.userId',
        // Nine `*Metric.updatedAt` columns declared required against a NULLABLE column.
        'UserMetric.updatedAt',
        'ModelMetric.updatedAt',
        'ModelVersionMetric.updatedAt',
      ])
    );
  });

  it('reports both directions of nullability drift, not just one', () => {
    // A read that fabricated drift in one direction (the reserved-word NOTNULL bug) would
    // show every finding pointing the same way.
    const nullability = report.findings.filter((f) => f.kind === 'nullability');
    expect(nullability.some((f) => f.declared === 'required')).toBe(true);
    expect(nullability.some((f) => f.declared === 'optional')).toBe(true);
  });

  it('reports the declared columns that do not exist', () => {
    expect(found('missing-column')).toEqual(
      expect.arrayContaining([
        'ModelFlag.sfwOnly',
        'Challenge.judgingEngine',
        'UserCosmeticShopPurchases.meta',
        'UserProfile.sfwBio',
        'UserProfile.sfwMessageAddedAt',
      ])
    );

    // The UserRank cleanup, guarded. arrayContaining above cannot fail on an EXTRA finding, so
    // re-declaring a dropped column would be silent without this. Controls that this is not
    // vacuous are already in this file: the nullability case pins that UserRank still produces a
    // missing-foreign-key finding (the differ visits the table), and the assertion above pins
    // that the kind is still emitted. Catches the 10 thumbs* only — the other 35 exist in the
    // frozen catalog, so re-declaring one is invisible here until the snapshot is recaptured.
    expect(found('missing-column').filter((c) => c.startsWith('UserRank.'))).toEqual([]);
  });

  it('reports the one uniqueness drift', () => {
    expect(found('uniqueness')).toContain('ImageResource.modelVersionId+name+imageId');
  });

  it('skips models backed by views or absent tables rather than reporting them', () => {
    expect(report.counts.relationsSkipped).toBeGreaterThan(0);
    expect(report.skippedModels.map((s) => s.model)).toEqual(
      expect.arrayContaining(['QuestionRank', 'AnswerRank'])
    );
  });

  /**
   * How much of the schema this pair says NOTHING about.
   *
   * 45 of 316 models take the skip branch and are compared on nothing — no column, no
   * relation, no unique declaration. `assessCoverage` does not object, correctly: its
   * threshold is half the relations, and this is 64 of 512. So the number is real, tolerable,
   * and was invisible in every output the tool produced until it was printed.
   *
   * Not pinned exactly, for the reason stated at the top of this file: a model added tomorrow
   * is on a table this frozen snapshot does not have, so the count only grows.
   */
  it('says how much of the schema it compared nothing about', () => {
    expect(report.skippedModels.length).toBeGreaterThanOrEqual(45);
    expect(report.skippedModels.length).toBeLessThan(schema.models.length / 2);
  });

  /**
   * 🔴 THIS SNAPSHOT CANNOT TELL A VIEW FROM AN ABSENT TABLE, and that is what the zero
   * below means. It carries no `views` key, so every skip is `unclassified` and
   * `missing-table` cannot fire at all — the zero is "not measured", not "clean".
   *
   * Measured against production on 2026-08-24, those 45 split 24 views / 21 ordinary tables
   * that exist right now and are missing only because this capture is 21 days old. So a
   * recapture is what turns this assertion from a zero into 21 findings; if you are here
   * because this test failed after recapturing, that is the tool working.
   */
  it('reports no missing tables, because this snapshot cannot say', () => {
    expect(catalog.views).toBeUndefined();
    expect(report.counts.modelsUnclassified).toBe(report.skippedModels.length);
    expect(report.counts.missingTables).toBe(0);
    expect(found('missing-table')).toEqual([]);
  });

  /**
   * The positive control on the zero above, and the reason it is not vacuous: the same
   * schema against the same catalog WITH a view list reports the absent tables. Without
   * this, `missing-table: 0` would be indistinguishable from a differ that never emits one.
   */
  it('does report them once the snapshot can say (positive control)', () => {
    const classified = compareSchemaToCatalog(schema, { ...catalog, views: ['QuestionRank'] });
    expect(classified.counts.missingTables).toBeGreaterThan(20);
    expect(classified.counts.modelsUnclassified).toBe(0);
    // Named as a view, so it is skipped rather than reported — the discriminator is the list,
    // not the table's name or its shape.
    expect(
      classified.findings.filter((f) => f.kind === 'missing-table').map((f) => f.table)
    ).not.toContain('QuestionRank');
  });
});

/**
 * The current capture: every declared column live, every FK carrying its actions — the opposite
 * case to 2026-08-03 above, so it pins what a recapture should change. Containment, not totals,
 * for the same reason.
 */
describe('production catalog snapshot (2026-10-20)', () => {
  const current = JSON.parse(
    readFileSync(join(here, 'fixtures/catalog-production-2026-10-20.json'), 'utf8')
  ) as DbCatalog;
  const currentReport = compareSchemaToCatalog(schema, current);
  const currentFound = (kind: DriftKind) =>
    currentReport.findings
      .filter((f) => f.kind === kind)
      .map((f) => `${f.table}.${f.columns.join('+')}`);

  it('is a catalog the differ could actually read, captured with a real instant', () => {
    expect(() => assertCatalogSanity(current)).not.toThrow();
    expect(assessCoverage(currentReport)).toEqual([]);
    expect(current.capturedAt).toBe('2026-10-20T16:23:29.382Z');
  });

  it('compares every referential action (a live capture carries them)', () => {
    expect(currentReport.counts.referentialActionUnknown).toBe(0);
    // Positive control on that zero: comparisons happened, and some disagreed.
    expect(currentReport.counts.relationsChecked).toBeGreaterThan(500);
    expect(currentReport.counts.referentialActionDrifts).toBeGreaterThan(0);
  });

  it('finds referential-action drift on ON UPDATE only', () => {
    // The accepted batch is declared `ON UPDATE Cascade` against a database `NoAction` on
    // hand-written foreign keys (App Blocks, mystery box). Inert while ids are never updated. An
    // ON DELETE disagreement is a different, live hazard and must not hide inside this batch.
    // Exception: `StorylineReport.storylineId` turns ON DELETE Cascade into SetNull in the
    // hand-applied `20261222120000_held_storyline`. Remove it when the catalog is recaptured after it.
    const inFlight = new Set(['StorylineReport.storylineId']);
    const actions = currentReport.findings.filter(
      (f) => f.kind === 'referential-action' && !inFlight.has(`${f.table}.${f.columns.join('+')}`)
    );
    const onDelete = (s: string) => /ON DELETE (\w+)/.exec(s)?.[1];
    const onUpdate = (s: string) => /ON UPDATE (\w+)/.exec(s)?.[1];
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.filter((f) => onDelete(f.declared) !== onDelete(f.actual))).toEqual([]);
    expect(actions.every((f) => onUpdate(f.declared) !== onUpdate(f.actual))).toBe(true);
    // Every one parsed — an unparseable string reads `undefined === undefined` above.
    expect(actions.every((f) => onDelete(f.actual) && onUpdate(f.actual))).toBe(true);
  });

  it('no longer reports the image relations repaired since 2026-08-03', () => {
    const repaired = ['ImageTagForReview.imageId', 'ImageTool.imageId', 'ImageTechnique.imageId'];
    // Positive control: all of them WERE reported against the earlier capture...
    expect(found('missing-foreign-key')).toEqual(expect.arrayContaining(repaired));
    // ...the constraint is in this one, validated...
    const fks = current.foreignKeys.filter(
      (k) => repaired.includes(`${k.table}.${k.columns.join('+')}`) && k.refTable === 'Image'
    );
    expect(fks.map((k) => `${k.table}.${k.columns.join('+')}`).sort()).toEqual(
      [...repaired].sort()
    );
    expect(fks.every((k) => k.validated === true)).toBe(true);
    // ...and missing-FK detection is still running on image relations in general.
    expect(currentFound('missing-foreign-key')).toEqual(
      expect.arrayContaining(['ImageResource.imageId', 'TagsOnImageNew.imageId'])
    );
    expect(currentFound('missing-foreign-key').filter((r) => repaired.includes(r))).toEqual([]);
  });

  it('reports no missing columns: every declared column was live at capture', () => {
    // Exceptions: columns declared ahead of their hand-applied migrations. Remove each when the
    // catalog is recaptured after it:
    //   `CsamReport.sendClaimId` / `CsamReport.sendClaimedAt`: `20261123120000_csam_report_send_claim`
    //   the six fork-provenance columns: `20261126120000_app_fork_provenance`
    //   `ScanLabelClaim.token` / `ScanLabelVote.claimToken`: `20261128120000_scan_label_claim_token`
    //   the four `ServiceDealFile.malwareScan*` columns: `20261128150000_creator_service_final_malware_scan`
    //   `ApiKey.workerDeviceId`: `20261130120000_worker_identity`
    //   `ServiceOffering.sellerAffirmation`: `20261202120000_service_offering_seller_affirmation`
    //   `Collection.archivedAt`: `20260831000000_collection_archived_at`
    //   `ModActivity.host`: `20261205120000_mod_activity_host`
    //   `OauthClient.skipConsent` / `OauthClient.tokenRateLimit`: `20261026173940_oauth_client_trusted_settings`
    //   the four `NewOrderPlayer.payout*` columns: `20261209120000_knights_new_order_player_and_link_review`
    //   `StorylineCollaborator.acceptedAt`: `20261215120000_storyline_collaborator_accepted`
    //   the four `Crucible` takedown columns: `20261203120000_crucible_takedown`
    //   `Crucible.ownerRemovalCount`: `20261216120000_crucible_owner_removal_count`
    //   `Crucible.bannerAbove`: `20271231120100_crucible_banner_above`
    //   the two `app_blocks.storage_*` columns: `20261218120000_app_block_storage_deleted_at`
    //   `Storyline.sparkImageId`: `20261220120000_storyline_spark_image`
    //   `StorylineReport.heldStorylineId` / `.storylineTitle`: `20261222120000_held_storyline`
    //   `app_listings.is_official`: `20261224120200_app_listing_official`
    //   `ServiceDealFile.removedAt`: `20261224150000_service_deal_file_removed_at`
    //   `ServiceDealFile.attestedAt`: `20261224150100_service_deal_file_attachment`
    //   `Article.bannerId`: `20261225120100_article_banner_image`
    //   `UserProfile.showcaseSections`: `20261106005437_user_profile_showcase_sections`
    //   `ResourceReview.postId` / `.releasedAt`: `20261231130000_resource_review_post_id`
    //   `BoxOpening.guaranteed`: `20261231000000_box_opening_guaranteed`
    //   `ModActivity.credential`: `20261231180000_mod_activity_credential`
    //   `GenerationPreset.surface`: `20261228120000_generation_preset_surface`
    //   `GenerationPreset.baseModel`: `20280103120000_generation_preset_base_model`
    //   `AuctionBase.kind` / `.addonKey`: `20280210120000_auction_base_kind`
    //   `ModActivity.reviewBatchId` / `.reviewTier` / `.declaredSuspect`: `20271114200000_mod_activity_review_batch`
    //   `app_listings.issue_tracker_url`: `20270103120000_app_listing_issue_tracker` — drop this
    //     entry once it is applied in every writable environment, together with the probe and
    //     fallback in `app-listing-issue-tracker.service.ts` (see its RETIREMENT note).
    //   `Feedback.appSourceCommit` / `.appSourceDirty`: `20270104120000_feedback_app_source_commit`
    //     — no-type, raw SQL in `app-feedback.service.ts`, which degrades while it is unapplied.
    //   `Article.systemCategoryId`: `20271112120000_article_system_category`
    //   `Image.nsfwAxes`: `20270105130000_image_nsfw_axes` — no-type, raw SQL in
    //     `image-nsfw-axes.ts`, which degrades while it is unapplied.
    //   `Image.firstVisibleAt`: `20271201120000_image_first_visible_at` — no-type, written only by
    //     the sortAt trigger the same migration installs.
    //   `ApiKey.tokenScopeWide`: `20271117180000_widen_token_scopes_bigint`
    //   the eight `app_block_publish_requests.actions_run_*` columns:
    //     `20271117130000_app_block_publish_request_actions_run_source` — no-type, raw SQL in
    //     `actions-run-source.service.ts`, which degrades while it is unapplied.
    //   `ServiceDealFile.scannedEtag` / `.scannedVersionId`: `20271119070000_service_deal_file_scanned_etag`
    //   the three `ServiceOffering.license*` and four `ServiceDeal.license*` columns:
    //     `20271120030000_service_license_presets`
    //   `ServiceDeal.reviewEnabledAt` and the four `ServiceOffering` review columns:
    //     `20271120100100_service_deal_reviews`
    //   `ServiceDeal.buyerDisclosureVersion` / `.buyerDisclosureLines`:
    //     `20271125130000_service_deal_buyer_disclosure`
    //   the three `ServiceOffering` request-form columns and the three `ServiceDeal` form columns:
    //     `20271128130000_service_request_form` — drop these at the next catalog recapture.
    //   `ModActivity.details`: `20271128140000_mod_activity_details`
    //   `OauthConsent.offlineBuzzLimit` / `.offlineBuzzPeriod`: `20271204120000_recipe_runner_ledger`
    //   the five redesign `UserProfile` columns (`about`, `backgroundImageId`, `sfwBackgroundImageId`,
    //     `pageTheme`, `pinnedItems`): `20271125120000_profile_redesign_customization`
    //   `CollectionItem.showcasedAt` / `UserProfile.folderRows`: `20271124120000_profile_folders`
    //   `UserProfile.sfwPageTheme`: `20271231120000_profile_sfw_page_theme`
    //   `ScanLabelClaim.releasedAt`: `20271208120000_scan_label_claim_released`
    //   `ScanLabelClaim.releaseReason`: `20271231210600_scan_label_claim_release_reason`
    //   `ModelFile.tensorSummary`: `20280103120000_model_file_tensor_summary`
    //   `ModelFile.deletedAt`: `20280106120000_model_file_deleted_at`
    //   `app_block_publish_requests.agent_review_override_reason`:
    //     `20280114120000_publish_request_agent_review_override`
    //   the five `app_blocks.actions_repository*` columns:
    //     `20280115120000_app_block_actions_repository_link` — no-type, raw SQL in
    //     `actions-repository-link.service.ts`, which reads them as "no link" while unapplied.
    //   the four `app_block_publish_requests.*_artifact_*` columns and
    //     `app_blocks.current_artifact_digest`: `20280120120000_app_block_artifact_digest` — no-type,
    //     raw SQL in `artifact-digest.service.ts`, which reads them as "nothing recorded" while unapplied.
    const inFlightColumns = new Set([
      'ModActivity.details',
      'CollectionItem.showcasedAt',
      'UserProfile.folderRows',
      'UserProfile.sfwPageTheme',
      'ScanLabelClaim.releasedAt',
      'ScanLabelClaim.releaseReason',
      'ModelFile.tensorSummary',
      'ModelFile.deletedAt',
      'app_block_publish_requests.agent_review_override_reason',
      'UserProfile.about',
      'UserProfile.backgroundImageId',
      'UserProfile.sfwBackgroundImageId',
      'UserProfile.pageTheme',
      'UserProfile.pinnedItems',
      'OauthConsent.offlineBuzzLimit',
      'OauthConsent.offlineBuzzPeriod',
      'ServiceDealFileEntry.copyDeleteStartedAt',
      'ServiceOffering.requestForm',
      'ServiceOffering.requestFormVersion',
      'ServiceOffering.fromPrice',
      'ServiceDeal.formVersion',
      'ServiceDeal.formAnswers',
      'ServiceDeal.priceBreakdown',
      'ServiceOffering.licensePreset',
      'ServiceOffering.licenseCustomText',
      'ServiceOffering.licenseAllowResale',
      'ServiceDeal.licensePreset',
      'ServiceDeal.licenseCustomText',
      'ServiceDeal.licenseAllowResale',
      'ServiceDeal.licenseAgreedAt',
      'ServiceDeal.reviewEnabledAt',
      'ServiceDeal.buyerDisclosureVersion',
      'ServiceDeal.buyerDisclosureLines',
      'ServiceOffering.allowReviewWork',
      'ServiceOffering.happyCount',
      'ServiceOffering.reviewCount',
      'ServiceOffering.happySortKey',
      'ServiceDealFile.scannedEtag',
      'ServiceDealFile.scannedVersionId',
      'ApiKey.tokenScopeWide',
      'BoxOpening.guaranteed',
      'ModActivity.credential',
      'GenerationPreset.surface',
      'GenerationPreset.baseModel',
      'AuctionBase.kind',
      'AuctionBase.addonKey',
      'ModActivity.reviewBatchId',
      'ModActivity.reviewTier',
      'ModActivity.declaredSuspect',
      'CsamReport.sendClaimId',
      'CsamReport.sendClaimedAt',
      'app_blocks.fork_of_app_block_id',
      'app_blocks.fork_of_commit_sha',
      'app_block_publish_requests.fork_of_app_block_id',
      'app_block_publish_requests.fork_of_commit_sha',
      'app_listings.forkable',
      'app_listings.fork_of_listing_id',
      'ScanLabelClaim.token',
      'ScanLabelVote.claimToken',
      'ServiceDealFile.malwareScanWorkflowId',
      'ServiceDealFile.malwareScanStartedAt',
      'ServiceDealFile.malwareScanSubmittedAt',
      'ServiceDealFile.malwareScanAttempts',
      'ApiKey.workerDeviceId',
      'ServiceOffering.sellerAffirmation',
      'Collection.archivedAt',
      'ModActivity.host',
      'OauthClient.skipConsent',
      'OauthClient.tokenRateLimit',
      'NewOrderPlayer.payoutBlockedAt',
      'NewOrderPlayer.payoutBlockReason',
      'NewOrderPlayer.payoutBlockedBy',
      'NewOrderPlayer.payoutReleaseFrom',
      'NewOrderPlayer.goldPending',
      'NewOrderPlayer.goldEarned',
      'NewOrderPlayer.goldConverted',
      'StorylineCollaborator.acceptedAt',
      'Crucible.takenDownAt',
      'Crucible.takenDownById',
      'Crucible.takedownReason',
      'Crucible.takedownRefundsCreator',
      'Crucible.ownerRemovalCount',
      'Crucible.bannerAbove',
      'app_blocks.storage_deleted_at',
      'app_blocks.storage_purged_at',
      'Storyline.sparkImageId',
      'StorylineReport.heldStorylineId',
      'StorylineReport.storylineTitle',
      'app_listings.is_official',
      'app_listings.issue_tracker_url',
      'UserProfile.showcaseSections',
      'Placement.track',
      'ServiceDealFile.removedAt',
      'ServiceDealFile.attestedAt',
      'Article.bannerId',
      'ResourceReview.postId',
      'ResourceReview.releasedAt',
      'Feedback.appSourceCommit',
      'Feedback.appSourceDirty',
      'ServiceOffering.declaredNsfwLevel',
      'ServiceOffering.scanWorkflowId',
      'ServiceOffering.scannedAt',
      'Article.systemCategoryId',
      'Image.nsfwAxes',
      'Image.firstVisibleAt',
      'app_user_scope_grants.confirm_within_limit_max_job',
      'app_user_scope_grants.publish_standing_version',
      'app_block_publish_requests.actions_run_repository',
      'app_block_publish_requests.actions_run_repository_id',
      'app_block_publish_requests.actions_run_repository_owner_id',
      'app_block_publish_requests.actions_run_sha',
      'app_block_publish_requests.actions_run_ref',
      'app_block_publish_requests.actions_run_workflow_ref',
      'app_block_publish_requests.actions_run_repository_visibility',
      'app_block_publish_requests.actions_run_id',
      'app_blocks.actions_repository_id',
      'app_blocks.actions_repository_owner_id',
      'app_blocks.actions_repository',
      'app_blocks.actions_repository_linked_by_user_id',
      'app_blocks.actions_repository_linked_at',
      'app_block_publish_requests.reviewed_artifact_digest',
      'app_block_publish_requests.reviewed_artifact_source_sha',
      'app_block_publish_requests.approved_artifact_digest',
      'app_block_publish_requests.shipped_artifact_digest',
      'app_blocks.current_artifact_digest',
      'ModelVersion.licensingFeeMarkup',
      // OAuth offline grant, migration 20271119140000_oauth_offline_grant (manual apply).
      'ApiKey.mintOrigin',
      'ApiKey.refreshFamilyId',
      'OauthConsent.offlineGrantedAt',
      // Staff licence-fee controls, migrations 20271121130000_licensing_fee_locked and
      // 20271121140000_licensing_fee_paid_by_invoice (manual apply).
      'ModelVersion.licensingFeeLocked',
      'ModelVersion.licensingFeePaidByInvoice',
      // Restricted licensing roots, migration 20271121150000_licensing_root_restricted (manual apply).
      'LicensingRoot.restricted',
      // Crucible starting images, migration 20271231170000_crucible_starting_images (manual apply).
      'Crucible.startingImageMode',
      'Crucible.startingImageNsfwLevel',
      'CrucibleEntry.referenceVerdict',
      'CrucibleEntry.referenceAttempts',
      'CrucibleEntry.referenceCheckedAt',
      'CrucibleEntry.referenceDetail',
    ]);
    expect(currentFound('missing-column').filter((c) => !inFlightColumns.has(c))).toEqual([]);
    // Control that the kind still fires against a catalog that is behind the schema.
    expect(found('missing-column').length).toBeGreaterThan(0);
  });
});
