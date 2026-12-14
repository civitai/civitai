import { NotificationCategory } from '~/server/common/enums';
import { actsAsModerator, credentialViewer } from '~/server/utils/image-media-visibility';
import type { CommentType } from '~/server/clickhouse/tracker';
import type { Context, ProtectedContext } from '~/server/createContext';
import { dbRead } from '~/server/db/client';
import { articleShareCookieName } from '~/server/services/article-share.helpers';
import { getArticleByShareToken } from '~/server/services/article-share.service';
import { canViewArticle } from '~/server/services/article-read';
import { assertBountyVisible } from '~/server/services/bounty-visibility';
import { hasEntityAccess } from '~/server/services/common.service';
import { assertCrucibleVisible, getAllBlockedCreatorIds } from '~/server/services/crucible.service';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { assertImageVisibleToViewer } from '~/server/services/image-visibility.service';
import { getModelVisibleToViewer } from '~/server/services/model-visibility.service';
import { canServeModel3DById } from '~/server/services/model3d.service';
import { credentialViews, ownerOrModeratorViewer } from '~/server/auth/full-user-credential';
import {
  getPostCommentsVisibility,
  postDetailReader,
} from '~/server/services/post-detail-visibility';
import { assertPostTextVisible } from '~/server/services/post-viewer-visibility.service';
import { createNotification } from '~/server/services/notification.service';
import { postTextOwnerNoticeSql } from '~/server/notifications/comment.notifications';
import { assertStorylineVisible } from '~/server/services/storyline.service';
import type { StoredCommentV3 } from '~/server/services/commentv3/write.service';
import {
  handleLogError,
  throwAuthorizationError,
  throwBadRequestError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { updateEntityMetric } from '~/server/utils/metric-helpers';
import {
  isComicProjectHidden,
  isPanelTainted,
  readerPanelsWhere,
} from '~/server/services/comics/chapter-visibility';
import { storylineReaderLevel } from '~/server/utils/storyline-reader-level';
import { nsfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { Flags } from '~/shared/utils/flags';
import {
  ArticleStatus,
  type CommentEntityType,
  ComicChapterStatus,
  ModelStatus,
} from '~/shared/utils/prisma/enums';

export type CommentReadContext = Pick<
  Context,
  'user' | 'features' | 'req' | 'cache' | 'apiKeyId' | 'apiKeyType' | 'subject' | 'tokenScope'
>;

/**
 * What one kind of entity adds to the comment rules every surface shares. The owner is not here:
 * `getBlockCheckOwnerIds` resolves it for every current entity type; a new one needs a case there.
 */
type CommentSurface = {
  /**
   * Throws not-found when the viewer may not see the entity's comments. Reads and writes;
   * `ownerSeesHeld` is the owner's view of their own held image, passed on reads only.
   */
  assertVisible?(
    entityId: number,
    ctx: CommentReadContext,
    view?: { ownerSeesHeld?: boolean }
  ): Promise<void>;
  /** Throws when the viewer may not write there: a create or an edit, or the owner's hide and pin. */
  assertWritable?(entityId: number, ctx: ProtectedContext): Promise<void>;
  /** Throws when the entity takes no new comments or edits; the owner may still hide and pin. */
  assertOpen?(entityId: number, ctx: ProtectedContext): Promise<void>;
  /** After a new comment commits: side effects only. */
  onCreated?(comment: StoredCommentV3, ctx: ProtectedContext): void;
  /** The ClickHouse comment event for a new comment, where it is not the default (`commentTrackTypes`). */
  trackAs?(comment: StoredCommentV3): { type: CommentType; entityId: number };
};

/** The storyline page's own gate, so a thread is never readable where its storyline is not. */
export async function assertStorylineThreadVisible(storylineId: number, ctx: CommentReadContext) {
  if (!getFeatureFlags(ctx).storylines) throw throwNotFoundError('Storyline not found');
  return assertStorylineVisible(storylineId, ctx.user, storylineReaderLevel(ctx, undefined));
}

export async function assertCrucibleCommentsVisible(crucibleId: number, ctx: CommentReadContext) {
  const { user } = ctx;
  const isModerator = actsAsModerator(ctx);
  await assertCrucibleVisible(crucibleId, {
    viewerId: user?.id,
    isModerator,
    isGreen: !!ctx.features?.isGreen,
    blockedCreatorIds: await getAllBlockedCreatorIds(credentialViewer(ctx)),
  });
}

const accessGated =
  (entityType: 'Article' | 'Post') => async (entityId: number, ctx: ProtectedContext) => {
    const [access] = await hasEntityAccess({
      entityType,
      entityIds: [entityId],
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
    });
    if (!access?.hasAccess)
      throw throwAuthorizationError('You do not have access to this resource.');
  };

/** A model's comments are for whoever may see the model: published, or its owner's; not `poi`. */
async function assertModelCommentsVisible(modelId: number, ctx: CommentReadContext) {
  if (!(await getModelVisibleToViewer(modelId, ctx.user, { owner: ownerOrModeratorViewer(ctx) })))
    throw throwNotFoundError('Model not found');
}

/**
 * A model takes comments while neither it nor its comments are locked (`meta.commentsLocked`, which
 * the page enforces only by hiding the discussion) and it has a published version. With exactly one, the
 * writer needs access to it: an early-access version would otherwise be discussed by readers it
 * still excludes. With more, the latest may be early access while an older one is open.
 */
async function assertModelOpen(modelId: number, ctx: ProtectedContext) {
  const model = await dbRead.model.findUnique({
    where: { id: modelId },
    select: {
      locked: true,
      meta: true,
      modelVersions: {
        take: 2,
        select: { id: true },
        where: { status: ModelStatus.Published },
        orderBy: { index: 'asc' },
      },
    },
  });
  if (!model) throw throwNotFoundError('Model not found');
  const commentsLocked = !!(model.meta as { commentsLocked?: boolean } | null)?.commentsLocked;
  if ((model.locked || commentsLocked) && !ctx.user.isModerator)
    throw throwAuthorizationError(model.locked ? 'Model is locked' : 'Comments are locked');
  const [version] = model.modelVersions;
  if (!version) throw throwNotFoundError('This model has no versions.');
  if (model.modelVersions.length > 1) return;
  const [access] = await hasEntityAccess({
    entityType: 'ModelVersion',
    entityIds: [version.id],
    userId: ctx.user.id,
    isModerator: ctx.user.isModerator,
    ignorePermanentPaidAccess: true,
  });
  if (!access?.hasAccess)
    throw throwAuthorizationError("You do not have access to this model's latest version.");
}

/**
 * An unpublished article's comments are its owner's, moderators', and those of a viewer whose share
 * link for it still opens the draft (round 1's cookie, re-resolved on every call).
 */
/**
 * A post's thread is readable to whoever may open the post: the post detail rule, less a post removed
 * for a ToS violation or set to Private, which only its owner and moderators keep
 * (getPostCommentsVisibility).
 */
async function assertPostCommentsVisible(postId: number, ctx: CommentReadContext) {
  const post = await dbRead.post.findFirst({
    where: {
      id: postId,
      ...getPostCommentsVisibility(postDetailReader(ctx.user, credentialViews(ctx))),
    },
    select: { id: true },
  });
  if (!post) throw throwNotFoundError('Post not found');
}

async function assertArticleCommentsVisible(articleId: number, ctx: CommentReadContext) {
  const article = await dbRead.article.findUnique({
    where: { id: articleId },
    select: { userId: true, status: true, availability: true },
  });
  if (!article) throw throwNotFoundError('Article not found');
  const published = article.status === ArticleStatus.Published;
  if (published && canViewArticle(article, undefined)) return;
  // Signed-out reads are edge-cached by URL; a link holder's answer must never be served to anyone else.
  // `edgeCacheIt` on a commentv3 read would rewrite ctx.cache after this and undo it.
  if (ctx.cache)
    Object.assign(ctx.cache, { skip: true, canCache: false, edgeTTL: 0, browserTTL: 0 });
  if (actsAsModerator(ctx) || article.userId === ctx.user?.id) return;
  // Follows the article availability rule for comments: owner and moderators only, no share link.
  if (published) throw throwNotFoundError('Article not found');
  const shared = await getArticleByShareToken({
    articleId,
    shareToken: ctx.req?.cookies?.[articleShareCookieName(articleId)],
    viewerId: ctx.user?.id,
  });
  if (shared.status !== 'ok') throw throwNotFoundError('Article not found');
}

/**
 * The comic reader's chapter rules (`comics/chapter-visibility.ts`), but not its `comicCreator`
 * flag or its early-access panel lock.
 */
async function assertComicChapterVisible(chapterId: number, ctx: CommentReadContext) {
  const chapter = await dbRead.comicChapter.findUnique({
    where: { id: chapterId },
    select: {
      status: true,
      panels: {
        where: readerPanelsWhere,
        select: { image: { select: { tosViolation: true, needsReview: true, ingestion: true } } },
      },
      project: {
        select: {
          userId: true,
          status: true,
          tosViolation: true,
          publishedAt: true,
          nsfwLevel: true,
          user: { select: { bannedAt: true } },
        },
      },
    },
  });
  if (
    !chapter ||
    chapter.panels.length === 0 ||
    (ctx.features?.isGreen &&
      chapter.project.nsfwLevel !== 0 &&
      Flags.intersects(chapter.project.nsfwLevel, nsfwBrowsingLevelsFlag)) ||
    (await isComicProjectHidden(chapter.project, credentialViewer(ctx)))
  )
    throw throwNotFoundError('Chapter not found');
  if (actsAsModerator(ctx) || chapter.project.userId === ctx.user?.id) return;
  if (chapter.status !== ComicChapterStatus.Published || chapter.panels.some(isPanelTainted))
    throw throwNotFoundError('Chapter not found');
}

/**
 * Tells the project owner about a new top-level comment on a chapter, deep-linked to it. Shares the
 * comment's `comment:v2:<id>` dedupe key with the thread notifications, and is queued first, so the
 * owner gets this one.
 */
async function notifyComicOwner(comment: StoredCommentV3, ctx: ProtectedContext) {
  if (comment.parentId) return;
  const chapter = await dbRead.comicChapter.findUnique({
    where: { id: comment.entityId },
    select: {
      projectId: true,
      position: true,
      name: true,
      project: { select: { userId: true, name: true } },
    },
  });
  if (!chapter || chapter.project.userId === comment.userId) return;
  await createNotification({
    type: 'new-comic-comment',
    key: `new-comic-comment:${chapter.projectId}:${chapter.position}:${comment.id}`,
    category: NotificationCategory.Comment,
    dedupeKey: `comment:v2:${comment.id}`,
    userId: chapter.project.userId,
    details: {
      comicProjectId: String(chapter.projectId),
      comicProjectName: chapter.project.name,
      chapterName: chapter.name,
      commenterUsername: ctx.user.username ?? 'Someone',
      chapterPosition: chapter.position,
      commentId: comment.id,
    },
  });
}

/**
 * Tells the post's owner about a new top-level comment on one of its texts, as a post comment
 * linked to the text slide. Named by the post, never the text: a notice outlives a later hold.
 * Same dedupe key as `notifyComicOwner`.
 */
async function notifyPostTextOwner(comment: StoredCommentV3, ctx: ProtectedContext) {
  if (comment.parentId) return;
  const [text] = await dbRead.$queryRawUnsafe<
    { postId: number; userId: number; title: string | null; anchorImageId: number | null }[]
  >(postTextOwnerNoticeSql, comment.entityId);
  // No image, no slide to open: the thread notices skip it too (`v3ThreadType`).
  if (!text?.anchorImageId || text.userId === comment.userId) return;
  await createNotification({
    type: 'new-post-comment',
    key: `new-comment-post-text:owner:v3:${comment.id}`,
    category: NotificationCategory.Comment,
    dedupeKey: `comment:v2:${comment.id}`,
    userId: text.userId,
    details: {
      version: 3,
      postId: text.postId,
      postTitle: text.title,
      commentId: comment.id,
      username: ctx.user.username ?? 'Someone',
      postTextId: comment.entityId,
      anchorImageId: text.anchorImageId,
    },
  });
}

/** Every entity type with a comment section, so a new one does not compile until it has an entry. */
export const commentSurfaces: Record<CommentEntityType, CommentSurface> = {
  article: { assertVisible: assertArticleCommentsVisible, assertWritable: accessGated('Article') },
  post: { assertVisible: assertPostCommentsVisible, assertWritable: accessGated('Post') },
  image: {
    assertVisible: async (imageId, ctx, view) =>
      void (await assertImageVisibleToViewer({
        id: imageId,
        userId: ownerOrModeratorViewer(ctx)?.id,
        isModerator: actsAsModerator(ctx),
        music: !!ctx.features?.music,
        ownerSeesHeld: view?.ownerSeesHeld ?? false,
      })),
    onCreated: (comment, ctx) => {
      if (comment.parentId) return;
      void updateEntityMetric({
        ctx,
        entityType: 'Image',
        entityId: comment.entityId,
        metricType: 'Comment',
      });
    },
  },
  review: {},
  bounty: {
    assertVisible: (bountyId, ctx) => assertBountyVisible({ bountyId }, ctx.user),
  },
  bountyEntry: {
    assertVisible: (entryId, ctx) => assertBountyVisible({ entryId }, ctx.user),
  },
  crucible: { assertVisible: assertCrucibleCommentsVisible },
  storyline: {
    assertVisible: async (id, ctx) => void (await assertStorylineThreadVisible(id, ctx)),
    assertWritable: async (id, ctx) => {
      if (ctx.user.isModerator) return;
      const storyline = await dbRead.storyline.findUnique({
        where: { id },
        select: { tosViolation: true },
      });
      if (storyline?.tosViolation)
        throw throwAuthorizationError('This storyline has been taken down.');
    },
  },
  challenge: {},
  comicChapter: {
    assertVisible: assertComicChapterVisible,
    onCreated: (comment, ctx) => void notifyComicOwner(comment, ctx).catch(handleLogError),
  },
  model: {
    assertVisible: assertModelCommentsVisible,
    assertOpen: assertModelOpen,
    // Every comment, replies too, keyed by the model: the model metrics job finds models to recount
    // by this event.
    trackAs: (comment) => ({ type: 'Model', entityId: comment.entityId }),
  },
  model3d: {
    assertVisible: async (id, ctx) => {
      const viewer = { userId: ownerOrModeratorViewer(ctx)?.id, isModerator: actsAsModerator(ctx) };
      if (!(await canServeModel3DById(id, viewer)))
        throw throwNotFoundError(`No 3D model with id ${id}`);
    },
  },
  // Nothing renders these comments, and the surface never wrote CommentV3.
  model3dReview: {
    assertWritable: async () => {
      throw throwBadRequestError('Comments on 3D model reviews are closed.');
    },
  },
  appListing: {},
  postText: {
    // Where `post.get` serves the text, and the post's own thread is readable (a ToS-removed or
    // Private post's text threads are its owner's and moderators' only).
    assertVisible: async (textId, ctx) => {
      const { postId } = await assertPostTextVisible(textId, ctx);
      await assertPostCommentsVisible(postId, ctx);
    },
    assertWritable: async (textId, ctx) => {
      const text = await dbRead.postText.findUnique({
        where: { id: textId },
        select: { postId: true },
      });
      if (!text) throw throwNotFoundError('Text not found');
      await accessGated('Post')(text.postId, ctx);
    },
    onCreated: (comment, ctx) => void notifyPostTextOwner(comment, ctx).catch(handleLogError),
  },
  // Feature Pages threads: members read and write them only in the feature frame (featurePages.*,
  // which also keeps the platform mirror); here only moderators reach them, to moderate.
  featurePage: {
    assertVisible: async (_id, ctx) => {
      if (!actsAsModerator(ctx)) throw throwNotFoundError('No comments on featurePage');
    },
    assertWritable: async () => {
      throw throwBadRequestError('Feature page comments are written from the feature page.');
    },
  },
};

export function commentSurface(entityType: string): CommentSurface {
  if (!Object.hasOwn(commentSurfaces, entityType))
    throw throwNotFoundError(`No comments on ${entityType}`);
  return commentSurfaces[entityType as keyof typeof commentSurfaces];
}
