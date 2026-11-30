import type { PGlite } from '@electric-sql/pglite';

/**
 * One way to put an image under each skill-check exclusion (`SKILL_CHECK_EXCLUSIONS`), keyed by the clause's name, for
 * the insert and serve tests (`pg` is read when a case runs, after the database boots). Each sets up the state for image `id` (seeded by `seedImage`, whose post id is the image id).
 */
export const exclusionCases = (pg: () => PGlite): [string, (id: number) => Promise<unknown>][] => [
  ['tos-violation', (id) => pg().query(`UPDATE "Image" SET "tosViolation"=true WHERE id=$1`, [id])],
  [
    'held-media',
    async (id) => {
      await pg().query(`UPDATE "Image" SET "userId"=40 WHERE id=$1`, [id]);
      await pg().query(`INSERT INTO "CsamReport" ("userId") VALUES (40)`);
    },
  ],
  [
    'csam-signal',
    (id) =>
      pg().query(`INSERT INTO "ScanLabelItem" ("imageId","voidReason") VALUES ($1,'csam-hold')`, [
        id,
      ]),
  ],
  [
    'minor-signal',
    async (id) => {
      await pg().query(`UPDATE "Image" SET "nsfwLevel"=4 WHERE id=$1`, [id]);
      await pg().query(`INSERT INTO "TagsOnImageDetails" ("imageId","tagId") VALUES ($1,5351)`, [
        id,
      ]);
    },
  ],
  [
    'unreadable-image',
    (id) => pg().query(`UPDATE "Image" SET ingestion='Pending' WHERE id=$1`, [id]),
  ],
  [
    'reported-image',
    (id) =>
      pg().query(
        `INSERT INTO "CsamReport" ("userId","images") VALUES (41, jsonb_build_array(jsonb_build_object('id',$1::int)))`,
        [id]
      ),
  ],
  [
    'open-report',
    async (id) => {
      await pg().query(`INSERT INTO "Report" ("id","status") VALUES (50,'Pending')`);
      await pg().query(`INSERT INTO "ImageReport" ("reportId","imageId") VALUES (50,$1)`, [id]);
    },
  ],
  [
    'open-post-report',
    async (id) => {
      await pg().query(`INSERT INTO "Report" ("id","status") VALUES (51,'Processing')`);
      await pg().query(`INSERT INTO "PostReport" ("reportId","postId") VALUES (51,$1)`, [id]);
    },
  ],
  [
    'open-model-report',
    async (id) => {
      await pg().query(`INSERT INTO "Model" ("id") VALUES (80)`);
      await pg().query(`INSERT INTO "ModelVersion" ("id","modelId") VALUES (81,80)`);
      await pg().query(
        `INSERT INTO "ImageResourceNew" ("imageId","modelVersionId") VALUES ($1,81)`,
        [id]
      );
      await pg().query(`INSERT INTO "Report" ("id","status") VALUES (52,'Pending')`);
      await pg().query(`INSERT INTO "ModelReport" ("reportId","modelId") VALUES (52,80)`);
    },
  ],
  [
    'open-user-report',
    async (id) => {
      await pg().query(`UPDATE "Image" SET "userId"=45 WHERE id=$1`, [id]);
      await pg().query(`INSERT INTO "Report" ("id","status") VALUES (53,'Pending')`);
      await pg().query(`INSERT INTO "UserReport" ("reportId","userId") VALUES (53,45)`);
    },
  ],
  [
    'prompt-flag',
    (id) => pg().query(`INSERT INTO "ImageFlag" ("imageId","promptNsfw") VALUES ($1,true)`, [id]),
  ],
  [
    'pending-appeal',
    (id) =>
      pg().query(
        `INSERT INTO "Appeal" ("entityType","entityId","status") VALUES ('Image',$1,'Pending')`,
        [id]
      ),
  ],
  [
    'text-scan-hold',
    (id) =>
      pg().query(
        `INSERT INTO "TextScanHold" ("entityType","entityId","status") VALUES ('Post',$1,'Pending')`,
        [id]
      ),
  ],
  [
    'uploader-banned-or-muted',
    async (id) => {
      await pg().query(`INSERT INTO "User" ("id","username","muted") VALUES (42,'m',true)`);
      await pg().query(`UPDATE "Image" SET "userId"=42 WHERE id=$1`, [id]);
    },
  ],
  [
    'minor-or-poi-model',
    async (id) => {
      await pg().query(`INSERT INTO "Model" ("id","minor") VALUES (60,true)`);
      await pg().query(`INSERT INTO "ModelVersion" ("id","modelId") VALUES (61,60)`);
      await pg().query(
        `INSERT INTO "ImageResourceNew" ("imageId","modelVersionId") VALUES ($1,61)`,
        [id]
      );
    },
  ],
  [
    'open-inquisitor-item',
    (id) =>
      pg().query(
        `INSERT INTO "KnightsQueueItem" ("questionKey","imageId","source","minRank","votesNeeded","status") VALUES ('knights.image.nsfwLevel',$1,'test','Inquisitor',1,'Inquisitor')`,
        [id]
      ),
  ],
];

/**
 * Moderation states `servableImage` refuses without a clause of their own. Each label names the legs that refuse it; a
 * CSAM block is also caught by 'held-media', on purpose, so a test fails only with both gone. The Inquisitor review also
 * refuses a block through `hasBlockMarker`.
 */
export const servableSafetyCases = (
  pg: () => PGlite
): [string, (id: number) => Promise<unknown>][] => [
  [
    'a pending minor review (servableImage needsReview leg)',
    (id) => pg().query(`UPDATE "Image" SET "needsReview"='minor' WHERE id=$1`, [id]),
  ],
  [
    'a SexualMinor block (servableImage blockedFor leg)',
    (id) => pg().query(`UPDATE "Image" SET "blockedFor"='SexualMinor' WHERE id=$1`, [id]),
  ],
  [
    "a CSAM block (servableImage blockedFor leg and held-media's image CSAM leg)",
    (id) => pg().query(`UPDATE "Image" SET "blockedFor"='CSAM' WHERE id=$1`, [id]),
  ],
];

/** Extra cases for clauses with more than one leg worth pinning. */
export const extraExclusionCases = (
  pg: () => PGlite
): [string, (id: number) => Promise<unknown>][] => [
  [
    'held-media, image leg (flagged for CSAM review)',
    (id) => pg().query(`UPDATE "Image" SET "needsReview"='csam' WHERE id=$1`, [id]),
  ],
  [
    'minor-signal, scan flag leg (minor detected)',
    async (id) => {
      const item = await pg().query<{ id: number }>(
        `INSERT INTO "ScanLabelItem" ("imageId") VALUES ($1) RETURNING id`,
        [id]
      );
      await pg().query(
        `INSERT INTO "ScanLabelFlag" ("itemId","source","flaggerVersion","workflowId","flaggedAt","snapshot") VALUES ($1,'t','1','wf-minor',now(),'{"minorDetected":"true"}')`,
        [item.rows[0].id]
      );
    },
  ],
  [
    'minor-signal, moderator vote leg (minor reason)',
    async (id) => {
      const item = await pg().query<{ id: number }>(
        `INSERT INTO "ScanLabelItem" ("imageId") VALUES ($1) RETURNING id`,
        [id]
      );
      await pg().query(
        `INSERT INTO "ScanLabelVote" ("itemId","userId","block","reason") VALUES ($1,9,true,'minor-realistic')`,
        [item.rows[0].id]
      );
    },
  ],
  [
    'minor-signal, moderator vote leg (school reason)',
    async (id) => {
      const item = await pg().query<{ id: number }>(
        `INSERT INTO "ScanLabelItem" ("imageId") VALUES ($1) RETURNING id`,
        [id]
      );
      await pg().query(
        `INSERT INTO "ScanLabelVote" ("itemId","userId","block","reason") VALUES ($1,9,true,'school-nsfw')`,
        [item.rows[0].id]
      );
    },
  ],
  [
    'minor-or-poi-model, poi leg',
    async (id) => {
      await pg().query(`INSERT INTO "Model" ("id","poi") VALUES (62,true)`);
      await pg().query(`INSERT INTO "ModelVersion" ("id","modelId") VALUES (63,62)`);
      await pg().query(
        `INSERT INTO "ImageResourceNew" ("imageId","modelVersionId") VALUES ($1,63)`,
        [id]
      );
    },
  ],
  [
    'text-scan-hold, image leg',
    (id) =>
      pg().query(
        `INSERT INTO "TextScanHold" ("entityType","entityId","status") VALUES ('Image',$1,'Pending')`,
        [id]
      ),
  ],
  [
    'uploader-banned-or-muted, deleted leg',
    async (id) => {
      await pg().query(`INSERT INTO "User" ("id","username","deletedAt") VALUES (43,'d',now())`);
      await pg().query(`UPDATE "Image" SET "userId"=43 WHERE id=$1`, [id]);
    },
  ],
];

/** Every table the exclusion cases write, for a test's TRUNCATE. */
export const EXCLUSION_TABLES =
  '"ImageReport","PostReport","ModelReport","UserReport","Report","ImageFlag","Appeal","TextScanHold","CsamReport","ImageCdnModeratorDelete","ImageResourceNew","ModelVersion","Model","User","ScanLabelItem","ScanLabelFlag","ScanLabelVote","TagsOnImageDetails","BlockedImage"';
