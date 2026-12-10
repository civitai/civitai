import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { sourceFiles } from '../../../../test/source-scan';
import { stripComments } from '../../../../test/strip-comments';

/**
 * Every read of `Image.blockedFor` / `Image.needsReview` in the server, keyed by file and enclosing
 * declaration, with what keeps the reason from a non-moderator. A new key, or a changed site count
 * under a known key, fails here until someone traces it and records the decision. The rule it
 * enforces: docs/features/image-rating.md, "Who can see it".
 *
 * - viewer-applied: every client-bound row passes through `imageForViewer`.
 * - projected: the client gets an explicit shape that names neither field.
 * - stripped: a helper or destructure removes or reduces each selected field.
 * - gate-only: the value decides a boolean, a refusal, a level or an enum; the row is not returned.
 * - server-internal: a job, webhook, write path or index write.
 * - moderator-only: reachable with a moderator credential alone.
 * - not-image: the field belongs to another model.
 */
type Decision =
  | 'viewer-applied'
  | 'projected'
  | 'stripped'
  | 'gate-only'
  | 'server-internal'
  | 'moderator-only'
  | 'not-image';

const ROOT = process.cwd();

const DECLARATION =
  /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\s*\*?\s*(\w+)|(?:const|let)\s+(\w+)\s*[=:])|^\s+(\w+)\s*:\s*\w*[Pp]rocedure\b/gm;

function enclosingDeclaration(text: string, offset: number): string {
  let found = '<module>';
  for (const m of text.matchAll(DECLARATION)) {
    if (m.index === undefined || m.index >= offset) break;
    found = m[1] ?? m[2] ?? m[3];
  }
  return found;
}

const PRISMA_SELECT = /\b(blockedFor|needsReview)\s*:\s*true\b/g;
const RAW_SELECT = /\bSELECT\s/g;
const PROJECTED = /"(blockedFor|needsReview)"/g;

/** `file#declaration` -> how many selects of either field it holds. */
function scannedSites(): Record<string, number> {
  const sites: Record<string, number> = {};
  const add = (key: string) => (sites[key] = (sites[key] ?? 0) + 1);
  for (const file of sourceFiles(ROOT)) {
    if (!file.startsWith('src/server/') && !file.startsWith('src/pages/api/')) continue;
    const text = stripComments(readFileSync(join(ROOT, file), 'utf8'));
    for (const m of text.matchAll(PRISMA_SELECT))
      add(`${file}#${enclosingDeclaration(text, m.index ?? 0)}`);
    for (const m of text.matchAll(RAW_SELECT)) {
      const start = m.index ?? 0;
      const end = text.slice(start).search(/\bFROM\b|`/);
      const projection = text.slice(start, end === -1 ? undefined : start + end);
      for (let hits = [...projection.matchAll(PROJECTED)].length; hits > 0; hits--)
        add(`${file}#${enclosingDeclaration(text, start)}`);
    }
  }
  return sites;
}

const LEDGER: Record<string, { decision: Decision; sites: number; evidence: string }> = {
  'src/pages/api/og.tsx#ogArticleImageSelect': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'servableArticleImage decides; only the url reaches the card',
  },
  'src/pages/api/v1/blocks/collections/index.ts#baseHandler': {
    decision: 'projected',
    sites: 2,
    evidence: 'toCoverFields: cover url and level',
  },
  'src/server/api-routes/mod/restore-images.ts#schema': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'liftableByUnblock split; answers ids',
  },
  'src/server/common/image-visibility.ts#imageRestrictionSelect': {
    decision: 'stripped',
    sites: 1,
    evidence: 'needsReview only, through withReviewForViewer or a gate',
  },
  'src/server/controllers/model-version.controller.ts#requestReviewHandler': {
    decision: 'not-image',
    sites: 1,
    evidence: 'ModelVersion.meta',
  },
  'src/server/controllers/model.controller.ts#requestReviewHandler': {
    decision: 'not-image',
    sites: 1,
    evidence: 'Model.meta',
  },
  'src/server/freshdesk-agent/freshdesk-investigation-tools.ts#investigateContent': {
    decision: 'moderator-only',
    sites: 1,
    evidence: 'support agent; private Freshdesk notes',
  },
  'src/server/jobs/apply-voted-tags.ts#applyDownvotes': {
    decision: 'not-image',
    sites: 1,
    evidence: 'TagsOnImageDetails',
  },
  'src/server/jobs/audit-remix-sources.ts#auditRemixSourcesJob': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'job skip check',
  },
  'src/server/jobs/daily-challenge-processing.ts#reviewEntriesForChallenge': {
    decision: 'gate-only',
    sites: 6,
    evidence: 'job; shadowSendable',
  },
  'src/server/jobs/image-ingestion.ts#removeBlockedImages': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'job; owner-exempt skip',
  },
  'src/server/jobs/image-ingestion.ts#reviewHeldBlockedImagesSql': {
    decision: 'gate-only',
    sites: 4,
    evidence: 'job; id partition',
  },
  'src/server/notifications/crucible.notifications.ts#crucibleNotifications': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'folded into a visible boolean in SQL',
  },
  'src/server/routers/comics.router.ts#getChapter': {
    decision: 'viewer-applied',
    sites: 2,
    evidence: 'withholdRestrictedPanelImages',
  },
  'src/server/routers/comics.router.ts#getOwnedImageOrThrow': {
    decision: 'stripped',
    sites: 1,
    evidence: 'destructures ingestion and blockedFor',
  },
  'src/server/routers/comics.router.ts#getProjectShell': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'hiddenReason; panels dropped',
  },
  'src/server/routers/comics.router.ts#getReferenceImages': {
    decision: 'projected',
    sites: 1,
    evidence: 'imageId, url, width, height',
  },
  'src/server/routers/comics.router.ts#selectPanelImage': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'ownerMediaAllowed',
  },
  'src/server/search-index/bounties.search-index.ts#bountiesSearchIndex': {
    decision: 'server-internal',
    sites: 1,
    evidence: 'index write; its WHERE keeps needsReview null',
  },
  'src/server/selectors/article.selector.ts#articleContentImageSelect': {
    decision: 'viewer-applied',
    sites: 2,
    evidence: 'getArticleById contentImages; article-share toShared',
  },
  'src/server/selectors/crucible.selector.ts#crucibleDetailSelect': {
    decision: 'stripped',
    sites: 2,
    evidence: 'withoutCheckedFields in getCrucibleDetail',
  },
  'src/server/selectors/image.selector.ts#imageSelect': {
    decision: 'viewer-applied',
    sites: 3,
    evidence: 'imageForViewer, or an explicit projection (challenge covers)',
  },
  'src/server/selectors/imagev2.selector.ts#getImageV2Select': {
    decision: 'server-internal',
    sites: 2,
    evidence: 'type only; no query selects with it',
  },
  'src/server/selectors/post.selector.ts#editPostImageSelect': {
    decision: 'viewer-applied',
    sites: 2,
    evidence: 'combinePostEditImageData',
  },
  'src/server/selectors/tag.selector.ts#imageTagCompositeSelect': {
    decision: 'not-image',
    sites: 1,
    evidence: 'ImageTag',
  },
  'src/server/services/account-deletion-images.ts#restoreAccountDeletionImageBatch': {
    decision: 'server-internal',
    sites: 1,
    evidence: 'write RETURNING',
  },
  'src/server/services/apps/doc-rating-media.ts#resolveDocMediaLevel': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'a level or pending',
  },
  'src/server/services/article-reframe.service.ts#readOwnSource': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'getReframeRefusal',
  },
  'src/server/services/article.service.ts#connectedArticleImages': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'withheldFromAuthor',
  },
  'src/server/services/article.service.ts#getArticleById': {
    decision: 'viewer-applied',
    sites: 1,
    evidence: 'contentImages and covers through imageForViewer',
  },
  'src/server/services/article.service.ts#getArticleScanStatus': {
    decision: 'stripped',
    sites: 2,
    evidence: 'blockedFor only, ownerVisibleBlockedFor; viewerIsModerator from the credential',
  },
  'src/server/services/article.service.ts#recomputeImageSelect': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'carriesImageHold',
  },
  'src/server/services/article.service.ts#rescanImageSelect': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'canRescanArticleImage; counts',
  },
  'src/server/services/article.service.ts#upsertArticle': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'ownerMediaAllowed',
  },
  'src/server/services/audio-scan/song-rating.ts#songLevel': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'a level',
  },
  'src/server/services/audio-scan/song-rating.ts#writeSongLevel': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'hasBlockMarker write guard',
  },
  'src/server/services/blocks/block-gated-images.service.ts#getBlockGatedImagesByIds': {
    decision: 'projected',
    sites: 2,
    evidence: 'imageId, status, level, url, size',
  },
  'src/server/services/blocks/block-image-upload.service.ts#gateBlockUploadImage': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'classify; generic refusal',
  },
  'src/server/services/blocks/block-post.service.ts#resolveAppPublishedImages': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'classifyGatedImageForViewer; explicit DTO',
  },
  'src/server/services/blocks/listing-media-audience.ts#listingMediaImageSelect': {
    decision: 'projected',
    sites: 2,
    evidence: 'projectListingMedia and listingReviewMedia: urls',
  },
  'src/server/services/blocks/listing-media-split.service.ts#readListingRedMediaManyForRender': {
    decision: 'projected',
    sites: 2,
    evidence: 'projectListingMedia: urls',
  },
  'src/server/services/blocks/showcase.service.ts#getModelShowcaseImages': {
    decision: 'projected',
    sites: 2,
    evidence: 'explicit DTO after the gate',
  },
  'src/server/services/cdn-access.service.ts#loadFacts': {
    decision: 'server-internal',
    sites: 2,
    evidence: 'CDN access decision',
  },
  'src/server/services/collection.service.ts#assertCollectionCoverAllowed': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'ownerMediaAllowed',
  },
  'src/server/services/collection.service.ts#setCollectionItemNsfwLevel': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'hasBlockMarker; generic refusal',
  },
  'src/server/services/collection.service.ts#updateCollectionItemsStatus': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'folded into a held state in SQL',
  },
  'src/server/services/comics/chapter-visibility.ts#coverBlockSelect': {
    decision: 'viewer-applied',
    sites: 1,
    evidence: 'withServableCover: imageForViewer',
  },
  'src/server/services/comics/chapter-visibility.ts#panelImageVisibilitySelect': {
    decision: 'viewer-applied',
    sites: 1,
    evidence: 'withholdRestrictedPanelImages',
  },
  'src/server/services/comics/public-comics.service.ts#getPublicComicForReader': {
    decision: 'viewer-applied',
    sites: 2,
    evidence: 'withholdRestrictedPanelImages',
  },
  'src/server/services/commentv3/surfaces.ts#assertComicChapterVisible': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'isPanelTainted',
  },
  'src/server/services/creator-announcement.service.ts#creatorAnnouncementSelect': {
    decision: 'stripped',
    sites: 2,
    evidence: 'servableCover destructures both',
  },
  'src/server/services/creator-announcement.service.ts#upsertCreatorAnnouncementRow': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'isClearOfReviewHold',
  },
  'src/server/services/creator-removed-images.service.ts#getImageStates': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'canAppeal',
  },
  'src/server/services/creator-service.service.ts#ownServiceOfferingSelect': {
    decision: 'viewer-applied',
    sites: 1,
    evidence: 'withOwnCover',
  },
  'src/server/services/creator-service.service.ts#serviceOfferingSelect': {
    decision: 'viewer-applied',
    sites: 1,
    evidence: 'withOwnCover / withVisitorCover',
  },
  'src/server/services/crucible-starting-image-rules.ts#startingImageSelect': {
    decision: 'projected',
    sites: 2,
    evidence: 'toStartingImageView',
  },
  'src/server/services/crucible-visibility.sql.ts#crucibleCoverScanSelect': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'isCrucibleHiddenByScan',
  },
  'src/server/services/crucible.service.ts#getUserActiveCrucibles': {
    decision: 'projected',
    sites: 1,
    evidence: 'imageUrl only',
  },
  'src/server/services/csam-image-review.ts#holdSongForCsam': {
    decision: 'server-internal',
    sites: 1,
    evidence: 'hold write',
  },
  'src/server/services/feedback-hq.service.ts#readCaptureScan': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'classifyBlockImageUploadScan',
  },
  'src/server/services/games/new-order.service.ts#addImageToQueue': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'held filter',
  },
  'src/server/services/games/new-order.service.ts#getImagesQueue': {
    decision: 'stripped',
    sites: 2,
    evidence: 'held filter; needsReview destructured',
  },
  'src/server/services/games/new-order.service.ts#getPlayerHistory': {
    decision: 'stripped',
    sites: 1,
    evidence: 'held filter; needsReview destructured',
  },
  'src/server/services/games/new-order.service.ts#getSanityCheckImage': {
    decision: 'projected',
    sites: 1,
    evidence: 'held filter; explicit DTO',
  },
  'src/server/services/games/new-order.service.ts#moderatorLockedLevel': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'a level',
  },
  'src/server/services/generation-input-urls.ts#assertStoredImageUrlsUnblocked': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'folded into a boolean in SQL',
  },
  'src/server/services/generation-input-urls.ts#assertKeysUsable': {
    decision: 'gate-only',
    sites: 4,
    evidence: 'folded into booleans in SQL',
  },
  'src/server/services/image-reactors.service.ts#getImageReactors': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'hidesReactors',
  },
  'src/server/services/image-scan-pipeline.ts#loadImageForScan': {
    decision: 'server-internal',
    sites: 2,
    evidence: 'scan pipeline; ownerIngestionSignalData',
  },
  'src/server/services/image-scan-pipeline.ts#resolveScanOutcome': {
    decision: 'server-internal',
    sites: 4,
    evidence: 'scan pipeline; ownerIngestionSignalData',
  },
  'src/server/services/image-scan-pipeline.ts#withheldLegOfSkippedLift': {
    decision: 'server-internal',
    sites: 2,
    evidence: 'scan pipeline; ownerIngestionSignalData',
  },
  'src/server/services/image-visibility.service.ts#assertImageVisibleToViewer': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'callers use it as a check or take id and owner',
  },
  'src/server/services/image.service.ts#getAllImagesUncaptured': {
    decision: 'viewer-applied',
    sites: 2,
    evidence: 'imageForViewer',
  },
  'src/server/services/image.service.ts#getEntityCoverImage': {
    decision: 'viewer-applied',
    sites: 1,
    evidence: 'imageForViewer',
  },
  'src/server/services/image.service.ts#getImageStatement': {
    decision: 'viewer-applied',
    sites: 2,
    evidence: "getImage's statement; getImageHandler: imageForViewer",
  },
  'src/server/services/image.service.ts#getImagesByEntity': {
    decision: 'viewer-applied',
    sites: 1,
    evidence: 'imageForViewer',
  },
  'src/server/services/image.service.ts#getIngestionResults': {
    decision: 'stripped',
    sites: 1,
    evidence: 'blockedFor only, ownerVisibleBlockedFor; viewer from the credential',
  },
  'src/server/services/image.service.ts#handleBlockImages': {
    decision: 'server-internal',
    sites: 2,
    evidence: 'moderator block write',
  },
  'src/server/services/image.service.ts#handleUnblockImages': {
    decision: 'server-internal',
    sites: 2,
    evidence: 'moderator unblock write',
  },
  'src/server/services/image.service.ts#resolveIngestionError': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'ingestionResolveRefusal',
  },
  'src/server/services/image.service.ts#setImagesNsfwLevel': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'hasBlockMarker',
  },
  'src/server/services/image.service.ts#updateImageNsfwLevel': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'hasBlockMarker',
  },
  'src/server/services/image.service.ts#writeKnightsLevel': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'hasBlockMarker',
  },
  'src/server/services/image.service.ts#writeModeratorBlock': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'folded into id sets',
  },
  'src/server/services/landing-spotlight.service.ts#songSelect': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'songSkipReason decides; the hero and the editor get the row title, hook and song id',
  },
  'src/server/services/model-cover.service.ts#getComCoverState': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'comCoverState',
  },
  'src/server/services/model-description-images.service.ts#connectedImageSelect': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'withheldOnSave: which stored media a save puts back',
  },
  'src/server/services/model-description-images.service.ts#servedModelDescriptions': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'servedBody: which media the served text keeps; only the text is returned',
  },
  'src/server/services/model3d.service.ts#getModel3DByPostId': {
    decision: 'projected',
    sites: 1,
    evidence: 'thumbnail id, url, name',
  },
  'src/server/services/post-image-move.service.ts#moveImagesToPost': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'getImageMoveRefusal',
  },
  'src/server/services/post.service.ts#editorHiddenImages': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'isHidden; projected rows',
  },
  'src/server/services/post.service.ts#playerCoverSelect': {
    decision: 'projected',
    sites: 2,
    evidence: 'getSongCoversForPlayer',
  },
  'src/server/services/post.service.ts#songCoverSelect': {
    decision: 'viewer-applied',
    sites: 1,
    evidence: 'combinePostEditImageData and setSongCover',
  },
  'src/server/services/post.service.ts#updatePostImage': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'ownerMediaAllowed',
  },
  'src/server/services/profile-customization.service.ts#backgroundImageSelect': {
    decision: 'viewer-applied',
    sites: 2,
    evidence: 'getProfileCustomization',
  },
  'src/server/services/promotion.service.ts#loadPromotedPost': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'assertGalleryPromotable',
  },
  'src/server/services/radio-import.service.ts#publishScannedRadioSongs': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'holds the publish; the row is not returned',
  },
  'src/server/services/remix-app.service.ts#readSource': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'runtimeSourceOf: id, url, size',
  },
  'src/server/services/remix-gallery.service.ts#loadSubmissionImage': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'refusal decisions',
  },
  'src/server/services/remix-gallery.service.ts#startReadyRemixSubmissionClocks': {
    decision: 'server-internal',
    sites: 1,
    evidence: 'job; counts',
  },
  'src/server/services/report.service.ts#canAppealOwnImage': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'a boolean',
  },
  'src/server/services/review-batch/review-batch.service.ts#readImageSignals': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'a tier',
  },
  'src/server/services/storyline.service.ts#assertStorylineSpark': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'refusal',
  },
  'src/server/services/storyline.service.ts#continuationPostSelect': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'continuationReadiness',
  },
  'src/server/services/tagsOnImageNew.service.ts#insertTagsOnImageNew': {
    decision: 'not-image',
    sites: 1,
    evidence: 'TagsOnImage',
  },
  'src/server/services/text-scan/actions/model-rules.ts#unpublishForModelRules': {
    decision: 'not-image',
    sites: 1,
    evidence: 'Model.meta',
  },
  'src/server/services/track-lyrics.service.ts#getSongLyrics': {
    decision: 'gate-only',
    sites: 3,
    evidence: 'folded into reviewed',
  },
  'src/server/services/user-preferences.service.ts#getHiddenImagesForUser': {
    decision: 'viewer-applied',
    sites: 2,
    evidence: 'imageForViewer',
  },
  'src/server/services/user-profile.service.ts#assertShowcaseItemsOwned': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'ownerMediaAllowed',
  },
  'src/server/services/user-profile.service.ts#updateUserProfile': {
    decision: 'gate-only',
    sites: 1,
    evidence: 'ownerMediaAllowed',
  },
  'src/server/utils/image-media-visibility.ts#viewerCanSeeSourceMedia': {
    decision: 'gate-only',
    sites: 2,
    evidence: 'a boolean',
  },
  'src/server/utils/public-cover-image.ts#publicCoverImageSelect': {
    decision: 'projected',
    sites: 2,
    evidence: 'toPublicCoverImage',
  },
};

describe('image moderation-reason reader ledger', () => {
  const scanned = scannedSites();

  it('has a decision for every select of blockedFor or needsReview', () => {
    const unclassified = Object.keys(scanned).filter((key) => !(key in LEDGER));
    expect(unclassified).toEqual([]);
  });

  it('is re-traced when a known reader gains or loses a select', () => {
    const changed = Object.entries(LEDGER)
      .filter(([key, entry]) => key in scanned && scanned[key] !== entry.sites)
      .map(([key, entry]) => `${key}: ledger ${entry.sites}, source ${scanned[key]}`);
    expect(changed).toEqual([]);
  });

  it('drops a reader that no longer selects either field', () => {
    const stale = Object.keys(LEDGER).filter((key) => !(key in scanned));
    expect(stale).toEqual([]);
  });
});
