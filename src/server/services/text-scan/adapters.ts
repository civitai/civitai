import { dbWrite } from '~/server/db/client';
import { applyCollectionTextScan } from '~/server/services/text-scan/actions/collection';
import { withCsamHold } from '~/server/services/text-scan/actions/csam-hold';
import { applyStorylineTextScan } from '~/server/services/text-scan/actions/storyline';
import type { ModerationAdapter } from '~/server/services/entity-moderation.service';
import { logToAxiom } from '~/server/logging/client';
import {
  applyImageCaptionTextScan,
  applyPostTextTextScan,
} from '~/server/services/text-scan/actions/image-caption';
import { createTextScanAdapter } from '~/server/services/text-scan/adapter';
import { applyRatingFloor, readRatedEntity } from '~/server/services/text-scan/rated-entities';

/**
 * A published post with a mention waits for this verdict before `postMentionsSql` tells anyone; the
 * stamp is what makes that read look at it again.
 */
export async function stampPostTextVerdict(postId: number) {
  // Never fails the verdict: a throw here would mark the scan Failed and rescan the post.
  try {
    await dbWrite.$executeRaw`
      UPDATE "Post" SET "updatedAt" = now()
      WHERE id = ${postId} AND "publishedAt" IS NOT NULL AND detail LIKE '%"mention:%'`;
  } catch (error) {
    logToAxiom({
      name: 'text-scan',
      type: 'error',
      message: 'post mention stamp failed',
      entityType: 'Post',
      entityId: postId,
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}

const applyPostTextScan = withCsamHold('Post', (args) => applyRatingFloor('Post', args));

export const postTextScanAdapter = createTextScanAdapter('Post', {
  applyTextScan: async (args) => {
    const result = await applyPostTextScan(args);
    await stampPostTextVerdict(args.entityId);
    return result;
  },
  readRating: (entityId) => readRatedEntity('Post', entityId),
});

export const bountyEntryTextScanAdapter = createTextScanAdapter('BountyEntry', {
  applyTextScan: async (args) => {
    await applyRatingFloor('BountyEntry', args);
  },
  readRating: (entityId) => readRatedEntity('BountyEntry', entityId),
});

export const collectionTextScanAdapter = createTextScanAdapter('Collection', {
  applyTextScan: async (args) => {
    await applyCollectionTextScan(args);
  },
});

export const storylineTextScanAdapter = createTextScanAdapter('Storyline', {
  applyTextScan: applyStorylineTextScan,
});

/**
 * The ModelRules LLM scan is gone: rows it left behind are neither retried nor deleted. Model rules
 * are matched literally where a model is published or edited (`checkModelRulesLiteralHold`).
 */
export const retiredModelRulesAdapter: ModerationAdapter = {
  ...createTextScanAdapter('ModelRules', {}),
  isEnabled: async () => false,
  isDarkForAll: async () => true,
};

export const imageCaptionTextScanAdapter = createTextScanAdapter('ImageCaption', {
  applyTextScan: applyImageCaptionTextScan,
});

export const postTextTextScanAdapter = createTextScanAdapter('PostText', {
  applyTextScan: withCsamHold('PostText', applyPostTextTextScan),
});

/**
 * An App Blocks shared document (content levels): an active verdict rates the document, as the
 * higher of its text level and its images' levels, when its text is still the text that was
 * scanned. Imported lazily: the rater reaches App Store code, which the scan pipeline must not load.
 */
export const appDocTextScanAdapter = createTextScanAdapter('AppDoc', {
  applyTextScan: async ({ entityId, outcome, subject, textHash }) => {
    const { applyAppDocTextScan } = await import('~/server/services/apps/doc-rater.service');
    const result = await applyAppDocTextScan({ outcome, subject, textHash });
    if (result.status !== 'rated') {
      logToAxiom({
        name: 'app-doc-rater',
        type: 'info',
        message: 'verdict not applied',
        entityId,
        status: result.status,
      });
    }
  },
});
