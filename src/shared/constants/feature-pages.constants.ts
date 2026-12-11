import { capitalize } from '~/utils/string-helpers';

// Literals of the data.civitai.com platform wire (its `PLATFORM` constant), shared with the feature
// frame and the platform's write path. They change only together with the platform.
export const FEATURE_PAGES_FEATURE_URN_PREFIX = 'urn:data.civitai.com:feature-pages/features/';

export const featurePageSlugRegex = /^[a-z0-9-]{1,64}$/;
/** The page title for a feature slug ("team-rally" -> "Team Rally"), so the tab names the feature. */
export function featurePageTitleFromSlug(slug: string) {
  const words = slug.split('-').filter(Boolean);
  if (!words.length) return 'Feature';
  return words.map(capitalize).join(' ');
}
/** The longest comment text the platform takes. */
export const FEATURE_PAGES_TEXT_MAX_LENGTH = 4000;
export const featurePageRequestUrnRegex =
  /^urn:data\.civitai\.com:feature-pages\/requests\/[A-Za-z0-9._@-]{1,200}$/;
/** A thread's subject: a feature by its slug, or a feature request. */
export const featurePageSubjectUrnRegex =
  /^urn:data\.civitai\.com:feature-pages\/(features\/[a-z0-9-]{1,64}|requests\/[A-Za-z0-9._@-]{1,200})$/;
/** A comment as the data connector names it: by its civitai comment id. */
export const featurePageConnectorCommentUrnRegex =
  /^urn:conn\.data\.civitai\.com:comments\/(\d{1,10})$/;
/** The civitai comment id a connector comment urn names; undefined for any other urn. */
export function featurePageCommentIdOfConnectorUrn(urn: string) {
  const id = Number(featurePageConnectorCommentUrnRegex.exec(urn)?.[1]);
  return Number.isInteger(id) && id >= 1 && id <= 2_147_483_647 ? id : undefined;
}
export const featurePageConnectorCommentUrn = (commentId: number) =>
  `urn:conn.data.civitai.com:comments/${commentId}`;
/** A comment the frame names: by its connector urn, or by the urn the platform mirror holds. */
export const featurePageCommentUrnRegex = new RegExp(
  `^urn:data\\.civitai\\.com:[A-Za-z0-9._@/:-]{1,300}$|${featurePageConnectorCommentUrnRegex.source}`
);

export const FEATURE_PAGES_MINE_MAX_REQUESTS = 100;
/** Live comment reads (featurePages.comments): the most per page, and the connector's cursor. */
export const FEATURE_PAGES_LIVE_READ_LIMIT_MAX = 50;
export const featurePageLiveCursorRegex = /^[A-Za-z0-9._:-]{1,512}$/;
/** Pinned to the platform's own host list (its frame-ancestors), not derived from the server
 * domains: an origin it does not list cannot frame the page. */
export const FEATURE_PAGES_HOST_ORIGINS = ['https://civitai.com', 'https://civitai.red'] as const;

export const FeaturePageFrameMessage = {
  Ready: 'fp-ready',
  /** Frame to host: its content height in CSS px, so the host sizes the iframe to fit. */
  Height: 'fp-height',
  Init: 'fp-init',
  Vote: 'fp-vote',
  VoteResult: 'fp-vote-result',
  Mine: 'fp-mine',
  MineResult: 'fp-mine-result',
  Comment: 'fp-comment',
  CommentEdit: 'fp-comment-edit',
  CommentRetract: 'fp-comment-retract',
  CommentReport: 'fp-comment-report',
  CommentResult: 'fp-comment-result',
  /** Frame to host: one subject's live comments, signed in or out. */
  Comments: 'fp-comments',
  CommentsResult: 'fp-comments-result',
  Navigate: 'NAVIGATE',
} as const;

export type FeaturePageFrameError = 'sign_in' | 'try_again' | 'refused' | 'blocked';

/** A Feature Pages comment is posted under its author's username, so an account without one is told to set it. */
export const FEATURE_PAGES_SET_USERNAME_MESSAGE = 'Set a username on your account to comment.';
