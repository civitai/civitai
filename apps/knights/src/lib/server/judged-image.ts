import { sql, type Expression, type SqlBool } from 'kysely';

/**
 * The player cast a ledger vote on this image: a queue rating or yes/no, or a skill check. Served by
 * `KnightsVote_playerId_imageId_idx`.
 */
export const votedOnImage = (playerId: number, imageId: Expression<number>) =>
  sql<SqlBool>`EXISTS (SELECT 1 FROM "KnightsVote" jv WHERE jv."playerId" = ${playerId} AND jv."imageId" = ${imageId})`;

/** The player answered this image in the apprenticeship, in any career. */
const answeredAsAcolyte = (playerId: number, imageId: Expression<number>) =>
  sql<SqlBool>`EXISTS (SELECT 1 FROM "KnightsApprenticeAnswer" ja WHERE ja."playerId" = ${playerId} AND ja."imageId" = ${imageId})`;

/**
 * The player already judged this image, as a Knight or as an Acolyte. An agreement check's answer is the players' own
 * verdict, and an Acolyte is shown each answer in the recap, so a Knight is never served or graded on an agreement check
 * this holds for, whatever `skillCheckServeJudged` says. The Acolyte draw checks `votedOnImage` only.
 */
export const judgedImage = (playerId: number, imageId: Expression<number>) =>
  sql<SqlBool>`(${votedOnImage(playerId, imageId)} OR ${answeredAsAcolyte(playerId, imageId)})`;
