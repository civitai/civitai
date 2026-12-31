import { imageUseTablesSql } from '@civitai/db-queries/test/image-uses';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import type * as FliptClient from '~/server/flipt/client';

/**
 * Model description images against real rows: the save guard, the put-back of media the saver was
 * not shown, the link core's locks, and what each viewer is served. Ids and uuids are invented.
 */

const raw = vi.hoisted(() => ({ on: false }));
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return {
    ...actual,
    isFlipt: vi.fn(async (flag: string) =>
      flag === actual.FLIPT_FEATURE_FLAGS.MODEL_DESCRIPTION_MEDIA_RAW
        ? raw.on
        : flag === actual.FLIPT_FEATURE_FLAGS.UPLOAD_BYTES_CHECK_OFF
    ),
  };
});
const clickhouseQuery = vi.hoisted(() => vi.fn(async () => [] as unknown[]));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: { $query: clickhouseQuery } }));

const { MODEL_DESCRIPTION_IMAGE_UNAVAILABLE_MESSAGE, MODEL_DESCRIPTION_OFF_SITE_IMAGE_MESSAGE } =
  await import('~/server/services/content-images.service');
const { linkContentImagesInTx } = await import('~/server/services/content-images.service');
const { linkModelDescriptionImages, prepareModelDescriptionSave, servedModelDescriptions } =
  await import('~/server/services/model-description-images.service');
const { modelUpsertSchema } = await import('~/server/schema/model.schema');
const { ImageConnectionType } = await import('~/server/common/enums');
const { allBrowsingLevelsFlag, publicBrowsingLevelsFlag, sfwBrowsingLevelsFlag } = await import(
  '~/shared/constants/browsingLevel.constants'
);

const OWNER = 7;
const OTHER = 8;
const MODERATOR = 1;
const MODEL = 1;
const uuid = (n: number) =>
  `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(
    3
  )}-${String(n).repeat(12)}`;
const OWN_ROW = uuid(1); // the owner's Scanned row
const OTHERS_ROW = uuid(2); // another user's row
const DEAL = uuid(3); // the owner's row, a deal file's copy
const ISSUED_OTHER = uuid(4); // no row, issued to another user
const UNRECORDED = uuid(5); // no row, no issue record
const ISSUED_OWNER = uuid(6); // no row, issued to the owner
const CSAM_HELD = uuid(7); // the owner's row, held for csam review
const LISTED = uuid(8); // the owner's Scanned row, listed on a CsamReport
const PENDING = uuid(9); // the owner's Pending row
const url = (key: string) => `https://image.civitai.com/x/${key}/original=true`;
const img = (key: string) => `<p><img src="${url(key)}" /></p>`;
const link = (key: string) => `<p><a href="${url(key)}">see</a></p>`;
const OFF_SITE = '<p><img src="https://example.com/cat.png" /></p>';

const issued = new Map<string, number>();
let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
    CREATE TYPE "NsfwLevel" AS ENUM ('None', 'Soft', 'Mature', 'X', 'Blocked');
    CREATE TABLE "Image" (
      id serial PRIMARY KEY, url text NOT NULL, "userId" int NOT NULL, type "MediaType" NOT NULL DEFAULT 'image',
      name text, ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Pending', "scanRequestedAt" timestamp(3),
      "nsfwLevel" int NOT NULL DEFAULT 0, "needsReview" text, "postId" int,
      "acceptableMinor" boolean NOT NULL DEFAULT false, "tosViolation" boolean NOT NULL DEFAULT false,
      "blockedFor" text, "createdAt" timestamp(3) NOT NULL DEFAULT now(), "updatedAt" timestamp(3),
      metadata jsonb, nsfw "NsfwLevel", "nsfwLevelLocked" boolean, "hideMeta" boolean,
      minor boolean NOT NULL DEFAULT false, poi boolean, "modelRestricted" boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "ImageConnection" ("imageId" int NOT NULL, "entityId" int NOT NULL, "entityType" text NOT NULL,
      PRIMARY KEY ("imageId", "entityType", "entityId"));
    CREATE TABLE "Model" (id int PRIMARY KEY, "nsfwLevel" int NOT NULL DEFAULT 0, minor boolean NOT NULL DEFAULT false);
  `);
  await h.pg.exec(imageUseTablesSql);
  await applyCsamReportListing((sql) => h.pg.exec(sql));
}, 60_000);
afterAll(() => h.stop());

const direct = async (strings: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
  const q = 'strings' in strings ? strings : Prisma.sql(strings, ...values);
  return h.pg.query(q.text, q.values as unknown[]);
};
const readQueries = vi.fn();

beforeEach(async () => {
  raw.on = false;
  const w = dbMock.dbWrite as unknown as Record<string, any>;
  w.$transaction.mockImplementation(((fn: never, opts: never) =>
    h.prisma.$transaction(fn, opts)) as never);
  w.$queryRaw.mockImplementation(
    (async (...args: Parameters<typeof direct>) => (await direct(...args)).rows) as never
  );
  w.image.findMany.mockImplementation(((args: never) => h.prisma.image.findMany(args)) as never);
  w.imageConnection.findMany.mockImplementation(((args: never) =>
    h.prisma.imageConnection.findMany(args)) as never);
  w.imageConnection.deleteMany.mockImplementation(((args: never) =>
    h.prisma.imageConnection.deleteMany(args)) as never);
  readQueries.mockReset();
  (dbMock.dbRead as unknown as Record<string, any>).$queryRaw.mockImplementation((async (
    ...args: Parameters<typeof direct>
  ) => {
    readQueries();
    return (await direct(...args)).rows;
  }) as never);
  issued.clear();
  issued.set(ISSUED_OTHER, OTHER);
  issued.set(ISSUED_OWNER, OWNER);
  redisMock.redis.mGet.mockReset();
  redisMock.redis.mGet.mockImplementation((async (keys: string[]) =>
    keys.map((k) => {
      const owner = issued.get(k.slice(k.lastIndexOf(':') + 1));
      return owner ? String(owner) : null;
    })) as never);
  clickhouseQuery.mockClear();
  await h.pg.exec(`
    TRUNCATE "Image", "ImageConnection", "ServiceDealFile", "Model";
    DELETE FROM "CsamReport";
    INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel", "needsReview") VALUES
      (1, '${OWN_ROW}', ${OWNER}, 'Scanned', 1, NULL),
      (2, '${OTHERS_ROW}', ${OTHER}, 'Scanned', 1, NULL),
      (3, '${DEAL}', ${OWNER}, 'Scanned', 1, NULL),
      (7, '${CSAM_HELD}', ${OWNER}, 'Scanned', 1, 'csam'),
      (8, '${LISTED}', ${OWNER}, 'Scanned', 1, NULL),
      (9, '${PENDING}', ${OWNER}, 'Pending', 0, NULL);
    SELECT setval(pg_get_serial_sequence('"Image"', 'id'), 100);
    INSERT INTO "ServiceDealFile" ("imageId", "scanKey") VALUES (3, '${DEAL}');
    INSERT INTO "CsamReport" (images) VALUES (jsonb_build_array(8));
  `);
});

const connect = (imageIds: number[], entityType: string = ImageConnectionType.Model) =>
  h.pg.exec(
    imageIds
      .map(
        (id) =>
          `INSERT INTO "ImageConnection" VALUES (${id}, ${MODEL}, '${entityType}') ON CONFLICT DO NOTHING;`
      )
      .join('\n')
  );
const imageUrls = async () =>
  (await h.pg.query<{ url: string }>(`SELECT url FROM "Image" ORDER BY id`)).rows.map((r) => r.url);
const connectedIds = async () =>
  (
    await h.pg.query<{ imageId: number }>(
      `SELECT "imageId" FROM "ImageConnection" WHERE "entityId" = ${MODEL} ORDER BY 1`
    )
  ).rows.map((r) => r.imageId);

/** A save of `description` over `stored`, as upsertModel runs it: guard and put-back, then link. */
async function save({
  description,
  stored,
  userId = OWNER,
  isModerator = false,
  modelId = MODEL as number | undefined,
  reportListedViewer,
}: {
  description: string;
  stored?: string;
  userId?: number;
  isModerator?: boolean;
  modelId?: number;
  reportListedViewer?: { seesReportListed: boolean; ownerSeesReportListed?: boolean };
}) {
  const written = await prepareModelDescriptionSave({
    modelId,
    ownerId: OWNER,
    userId,
    isModerator,
    reportListedViewer,
    sent: { description },
    stored: { description: stored },
  });
  await linkModelDescriptionImages({
    modelId: MODEL,
    ownerId: OWNER,
    editorId: userId,
    written,
    stored: { description: stored },
  });
  return written.description!;
}

describe('the save guard, on urls a save adds', () => {
  it.each([
    ["another user's row", OTHERS_ROW, MODEL_DESCRIPTION_IMAGE_UNAVAILABLE_MESSAGE],
    [
      "a deal file's copy",
      DEAL,
      'This image is a copy of a delivery file and cannot be used here.',
    ],
    ['a key issued to another user', ISSUED_OTHER, MODEL_DESCRIPTION_IMAGE_UNAVAILABLE_MESSAGE],
  ])('refuses %s and writes nothing', async (_case, key, message) => {
    const before = await imageUrls();

    await expect(save({ description: img(key), stored: '<p>old</p>' })).rejects.toMatchObject({
      message,
    });

    expect(await imageUrls()).toEqual(before);
    expect(await connectedIds()).toEqual([]);
  });

  it('saves an unrecorded key and a link to a site image with no row, and makes no row', async () => {
    const before = await imageUrls();

    await save({ description: img(UNRECORDED) + link(uuid(0)), stored: '<p>old</p>' });

    expect(await imageUrls()).toEqual(before);
    expect(await connectedIds()).toEqual([]);
  });

  it("saves a new model from the owner's template holding the owner's legacy keys", async () => {
    await expect(
      save({ description: img(UNRECORDED) + img(OWN_ROW), modelId: undefined })
    ).resolves.toContain(UNRECORDED);
  });

  it('never refuses what the stored text already holds, and makes no row for it', async () => {
    const stored = [OTHERS_ROW, DEAL, ISSUED_OTHER, UNRECORDED].map(img).join('') + link(uuid(0));
    const before = await imageUrls();

    await save({ description: stored + '<p>edited</p>', stored });

    expect(await imageUrls()).toEqual(before);
    // Another user's row and a deal file's copy never connect.
    expect(await connectedIds()).toEqual([]);
  });

  it('links a key issued to the owner as a Pending row (control)', async () => {
    await save({ description: img(ISSUED_OWNER), stored: '<p>old</p>' });

    const { rows } = await h.pg.query<{ userId: number; ingestion: string }>(
      `SELECT "userId", ingestion::text FROM "Image" WHERE url = '${ISSUED_OWNER}'`
    );
    expect(rows).toEqual([{ userId: OWNER, ingestion: 'Pending' }]);
    expect((await connectedIds()).length).toBe(1);
  });
});

describe('whether a link may change the model level', () => {
  const link = (field: 'description' | 'sfwDescription', text: string) =>
    linkModelDescriptionImages({
      modelId: MODEL,
      ownerId: OWNER,
      editorId: OWNER,
      written: { [field]: text },
    });

  it('is so for a new Pending row on the .com face, which the face check fails on', async () => {
    expect((await link('sfwDescription', img(ISSUED_OWNER))).levelMayChange).toBe(true);
  });

  it('is so for a scanned row it links', async () => {
    expect((await link('description', img(OWN_ROW))).levelMayChange).toBe(true);
  });

  it('is not for a new Pending row in the description (control)', async () => {
    expect((await link('description', img(ISSUED_OWNER))).levelMayChange).toBe(false);
  });
});

describe('the issuer rule on a save', () => {
  it('looks up no issue record or request log for a key the stored text already holds', async () => {
    const stored = img(ISSUED_OWNER) + img(UNRECORDED);

    await save({ description: stored + '<p>edited</p>', stored });

    const looked = redisMock.redis.mGet.mock.calls.flatMap(([keys]) => keys as string[]);
    expect(looked.filter((k) => k.endsWith(ISSUED_OWNER) || k.endsWith(UNRECORDED))).toEqual([]);
    expect(clickhouseQuery).not.toHaveBeenCalled();
    expect(await connectedIds()).toEqual([]);
  });
});

describe('the put-back of media the saver was not shown', () => {
  it("keeps a csam-held image through the owner's save of the edit form", async () => {
    const stored = img(OWN_ROW) + img(CSAM_HELD);
    await connect([1, 7]);
    const [editForm] = await servedModelDescriptions(
      [{ id: MODEL, ownerId: OWNER, field: 'description', text: stored }],
      {
        userId: OWNER,
        reportListed: { userId: OWNER, seesReportListed: false },
        browsingLevel: allBrowsingLevelsFlag,
      },
      { edit: true, ignoreRawFlag: true }
    );
    expect(editForm).not.toContain(url(CSAM_HELD));

    const written = await save({ description: editForm + '<p>edited</p>', stored });

    expect(written).toContain(CSAM_HELD);
    expect(await connectedIds()).toEqual([1, 7]);
  });

  it("keeps a report-listed image through a moderator's save that never showed it", async () => {
    const stored = img(OWN_ROW) + img(LISTED);
    await connect([1, 8]);

    const written = await save({
      description: img(OWN_ROW) + '<p>edited</p>',
      stored,
      userId: MODERATOR,
      isModerator: true,
    });

    expect(written).toContain(LISTED);
    expect(await connectedIds()).toEqual([1, 8]);
  });

  it('drops a report-listed image a moderator who sees them was shown and deleted', async () => {
    const stored = img(OWN_ROW) + img(LISTED);
    await connect([1, 8]);

    const written = await save({
      description: img(OWN_ROW) + '<p>edited</p>',
      stored,
      userId: MODERATOR,
      isModerator: true,
      reportListedViewer: { seesReportListed: true },
    });

    expect(written).not.toContain(LISTED);
    expect(await connectedIds()).toEqual([1]);
  });

  it('keeps an own report-listed image through an owner save on a credential not shown it', async () => {
    const stored = img(OWN_ROW) + img(LISTED);
    await connect([1, 8]);

    const written = await save({
      description: img(OWN_ROW) + '<p>edited</p>',
      stored,
      reportListedViewer: { seesReportListed: false, ownerSeesReportListed: false },
    });

    expect(written).toContain(LISTED);
    expect(await connectedIds()).toEqual([1, 8]);
  });

  it('drops an image the owner deleted and was shown (control)', async () => {
    const stored = img(OWN_ROW) + img(PENDING);
    await connect([1, 9]);

    const written = await save({ description: img(OWN_ROW), stored });

    expect(written).not.toContain(PENDING);
    expect(await connectedIds()).toEqual([1]);
  });
});

describe.each(['description', 'sfwDescription'] as const)('stickers in %s', (field) => {
  const sticker = (id: number) =>
    `<span data-id="${id}" data-label="wave" data-type="sticker"></span>`;
  let held: { userId: number; cosmeticId: number }[] = [];

  beforeEach(() => {
    held = [];
    dbMock.dbWrite.userCosmetic.findMany.mockImplementation((async ({
      where,
    }: {
      where: { userId: number; cosmeticId: { in: number[] } };
    }) =>
      held
        .filter((h) => h.userId === where.userId && where.cosmeticId.in.includes(h.cosmeticId))
        .map(({ cosmeticId }) => ({ cosmeticId, cosmetic: { data: {} } }))) as never);
    dbMock.dbRead.cosmetic.findMany.mockResolvedValue([{ name: 'Wave' }] as never);
  });

  const saveField = async (text: string, { stored = '', userId = OWNER } = {}) => {
    const written = await prepareModelDescriptionSave({
      modelId: MODEL,
      ownerId: OWNER,
      userId,
      isModerator: userId === MODERATOR,
      sent: { [field]: modelUpsertSchema.shape[field].parse(text) },
      stored: { [field]: stored },
    });
    return written[field];
  };

  it('saves one the owner holds', async () => {
    held = [{ userId: OWNER, cosmeticId: 2 }];
    expect(await saveField(`<p>hi ${sticker(2)}</p>`)).toContain('data-type="sticker"');
  });

  it("refuses one the owner does not hold, even when it is the saving moderator's", async () => {
    held = [{ userId: MODERATOR, cosmeticId: 2 }];
    const refusal = "The model's author doesn't own these stickers: Wave";
    await expect(saveField(`<p>${sticker(2)}</p>`)).rejects.toThrow(refusal);
    await expect(saveField(`<p>${sticker(2)}</p>`, { userId: MODERATOR })).rejects.toThrow(refusal);
  });

  it('keeps one copied over from the other description', async () => {
    const other = field === 'description' ? 'sfwDescription' : 'description';
    const written = await prepareModelDescriptionSave({
      modelId: MODEL,
      ownerId: OWNER,
      userId: OWNER,
      sent: { [field]: modelUpsertSchema.shape[field].parse(`<p>${sticker(1)}</p>`) },
      stored: { [other]: `<p>${sticker(1)}</p>` },
    });
    expect(written[field]).toContain('data-type="sticker"');
  });

  it('keeps one already stored, also when a withheld image is put back', async () => {
    const entityType =
      field === 'description' ? ImageConnectionType.Model : ImageConnectionType.ModelSfw;
    await connect([1, 8], entityType);
    const stored = `<p>${sticker(1)}</p>${img(OWN_ROW)}${img(LISTED)}`;

    const written = await saveField(`<p>edited ${sticker(1)}</p>${img(OWN_ROW)}`, {
      stored,
      userId: MODERATOR,
    });

    expect(written).toContain(LISTED);
    expect(written).toContain('data-type="sticker"');
  });
});

describe('the link core', () => {
  // PGlite has one connection, so two linkers cannot race here. This pins that the url locks are
  // taken inside the linking transaction and before the rows are looked up.
  it('takes the url locks in its transaction before it looks up the rows', async () => {
    const calls: string[] = [];
    const held = await h.prisma.$transaction(async (tx) => {
      const logged = new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop === '$queryRaw')
            return (strings: TemplateStringsArray, ...values: unknown[]) => {
              calls.push(strings.join('?').includes('pg_advisory_xact_lock') ? 'lock' : 'query');
              return target.$queryRaw(strings, ...values);
            };
          if (prop === 'image')
            return new Proxy(target.image, {
              get(image, method) {
                if (method === 'findMany')
                  return (args: never) => {
                    calls.push('find');
                    return image.findMany(args);
                  };
                return Reflect.get(image, method);
              },
            });
          return Reflect.get(target, prop, receiver);
        },
      });
      await linkContentImagesInTx(logged, {
        entityType: ImageConnectionType.Model,
        entityId: MODEL,
        media: [{ url: OWN_ROW, type: 'image' }],
        ownerId: OWNER,
        creatable: () => false,
      });
      return tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'
      `;
    });

    expect(calls.indexOf('lock')).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('lock')).toBeLessThan(calls.indexOf('find'));
    expect(held[0].n).toBe(1);
  });
});

describe('media urls that are not site uploads', () => {
  const NON_UPLOAD = 'https://example.com/cat.png';
  const media = (src: string, type = 'image') =>
    `<edge-media url="${src}" type="${type}"></edge-media>`;

  it.each([
    ['an image', 'image'],
    ['a video', 'video'],
  ])('refuses %s a save adds, and makes no row', async (_case, type) => {
    const before = await imageUrls();

    await expect(
      save({ description: media(NON_UPLOAD, type), stored: '<p>old</p>' })
    ).rejects.toMatchObject({ message: MODEL_DESCRIPTION_OFF_SITE_IMAGE_MESSAGE });

    expect(await imageUrls()).toEqual(before);
  });

  it('saves one the stored text holds, makes no row, and keeps a row it has linked', async () => {
    await h.pg.exec(`INSERT INTO "Image" (id, url, "userId", ingestion) VALUES
      (20, 'https://example.com/linked.png', ${OWNER}, 'Scanned')`);
    await connect([20]);
    const stored = media(NON_UPLOAD) + media('https://example.com/linked.png');
    const before = await imageUrls();

    await save({ description: stored + '<p>edited</p>', stored });

    expect(await imageUrls()).toEqual(before);
    expect(await connectedIds()).toEqual([20]);
  });

  it.each([
    ['a bare image key', media(ISSUED_OWNER)],
    ['a bare video key', media(ISSUED_OWNER, 'video')],
  ])('links %s issued to the owner (control)', async (_case, description) => {
    await save({ description, stored: '<p>old</p>' });

    expect(await imageUrls()).toContain(ISSUED_OWNER);
    expect((await connectedIds()).length).toBe(1);
  });
});

describe('off-site images', () => {
  it('refuses one a save adds, with MODEL_DESCRIPTION_OFF_SITE_IMAGE_MESSAGE', async () => {
    await expect(
      save({ description: img(OWN_ROW) + OFF_SITE, stored: img(OWN_ROW) })
    ).rejects.toMatchObject({ message: MODEL_DESCRIPTION_OFF_SITE_IMAGE_MESSAGE });
  });

  it('saves one the stored text already holds', async () => {
    const stored = OFF_SITE;
    await expect(save({ description: stored + '<p>edited</p>', stored })).resolves.toContain(
      'example.com'
    );
  });

  it('is served to the owner and not to a reader', async () => {
    const text = OFF_SITE + '<p>words</p>';
    const serve = (userId: number) =>
      servedModelDescriptions([{ id: MODEL, ownerId: OWNER, field: 'description', text }], {
        userId,
        reportListed: { userId, seesReportListed: false },
        browsingLevel: allBrowsingLevelsFlag,
      });

    expect((await serve(OWNER))[0]).toContain('example.com');
    const [reader] = await serve(OTHER);
    expect(reader).not.toContain('example.com');
    expect(reader).toContain('words');
  });
});

// Who is served which description image was decided in civitai/civitai#12192 (its intent and plan).
describe('the served description', () => {
  const TEXT = img(OWN_ROW) + img(UNRECORDED) + img(PENDING) + img(CSAM_HELD) + link(UNRECORDED);
  const serve = (viewer: { userId: number; isModerator?: boolean }) =>
    servedModelDescriptions([{ id: MODEL, ownerId: OWNER, field: 'description', text: TEXT }], {
      ...viewer,
      reportListed: { userId: viewer.userId, seesReportListed: !!viewer.isModerator },
      browsingLevel: allBrowsingLevelsFlag,
    }).then(([text]) => text!);
  beforeEach(() => connect([1, 7, 9]));

  it('serves the stored text while the raw flag is on', async () => {
    raw.on = true;
    expect(await serve({ userId: OTHER })).toBe(TEXT);
  });

  it('serves a reader only the linked, cleared images, and no link to an unlinked one', async () => {
    const served = await serve({ userId: OTHER });

    expect(served).toContain(url(OWN_ROW));
    for (const key of [UNRECORDED, PENDING, CSAM_HELD]) expect(served).not.toContain(key);
    expect(served).toContain('see');
  });

  it('serves the owner all but the csam-held image', async () => {
    const served = await serve({ userId: OWNER });

    for (const key of [OWN_ROW, UNRECORDED, PENDING]) expect(served).toContain(key);
    expect(served).not.toContain(CSAM_HELD);
  });

  it('serves a moderator everything', async () => {
    expect(await serve({ userId: MODERATOR, isModerator: true })).toBe(TEXT);
  });

  it("serves a reader of another owner's model only that owner's linked images", async () => {
    await connect([2]);
    const [served] = await servedModelDescriptions(
      [{ id: MODEL, ownerId: OTHER, field: 'description', text: TEXT + img(OTHERS_ROW) }],
      {
        userId: 99,
        reportListed: { userId: 99, seesReportListed: false },
        browsingLevel: allBrowsingLevelsFlag,
      }
    );
    expect(served).toContain(OTHERS_ROW);
    expect(served).not.toContain(OWN_ROW);
  });
});

describe('the reader filter cost guard', () => {
  const serve = (text: string) =>
    servedModelDescriptions([{ id: MODEL, ownerId: OWNER, field: 'description', text }], {
      userId: OTHER,
      reportListed: { userId: OTHER, seesReportListed: false },
      browsingLevel: allBrowsingLevelsFlag,
    }).then(([served]) => served);

  it.each([
    ['plain text', '<p>A checkpoint for portraits.</p>'],
    ['a link to a civitai model page', '<p><a href="https://civitai.com/models/123">v1</a></p>'],
  ])('makes no query for %s', async (_case, text) => {
    expect(await serve(text)).toBe(text);
    expect(readQueries).not.toHaveBeenCalled();
  });

  it('still filters an entity-encoded link to a withheld image', async () => {
    const encoded = `<p><a href="https://image&#x2E;civitai&#x2E;com/x/${UNRECORDED}/original=true">see</a></p>`;

    const served = await serve(encoded);

    expect(readQueries).toHaveBeenCalledTimes(1);
    expect(served).not.toContain(UNRECORDED);
  });
});

// Who is served which description image was decided in civitai/civitai#12192 (its intent and plan).
describe("the reader's rating cap", () => {
  // A non-mature model's own images (10-12) and its .com face's (20-23), all the owner's.
  const key = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const PG = key(10);
  const R = key(11);
  const R_STALE = key(12); // linked by a save whose level recompute never ran
  const FACE_PG = key(20);
  const FACE_PENDING = key(21);
  const FACE_R = key(22);
  const FACE_FLAGGED = key(23);
  beforeEach(async () => {
    await h.pg.exec(`
      INSERT INTO "Image" (id, url, "userId", ingestion, "nsfwLevel", "needsReview", "modelRestricted") VALUES
        (10, '${PG}', ${OWNER}, 'Scanned', 1, NULL, FALSE),
        (11, '${R}', ${OWNER}, 'Scanned', 4, NULL, FALSE),
        (12, '${R_STALE}', ${OWNER}, 'Scanned', 4, NULL, FALSE),
        (20, '${FACE_PG}', ${OWNER}, 'Scanned', 1, NULL, FALSE),
        (21, '${FACE_PENDING}', ${OWNER}, 'Pending', 0, NULL, FALSE),
        (22, '${FACE_R}', ${OWNER}, 'Scanned', 4, NULL, FALSE),
        (23, '${FACE_FLAGGED}', ${OWNER}, 'Scanned', 1, 'minor', FALSE);
    `);
    await connect([10, 11]);
    await connect([20, 21, 22, 23], ImageConnectionType.ModelSfw);
  });
  const serve = (
    field: 'description' | 'sfwDescription',
    text: string,
    browsingLevel: number,
    userId?: number
  ) =>
    servedModelDescriptions([{ id: MODEL, ownerId: OWNER, field, text }], {
      userId,
      reportListed: { userId, seesReportListed: false },
      browsingLevel,
    }).then(([served]) => served!);

  it.each([
    ['a .com viewer', sfwBrowsingLevelsFlag, OTHER],
    ['a signed-out reader', publicBrowsingLevelsFlag, undefined],
  ])("serves %s a model's own PG image and not its R one", async (_who, level, userId) => {
    const served = await serve('description', img(PG) + img(R), level, userId);
    expect(served).toContain(PG);
    expect(served).not.toContain(R);
  });

  it('serves the R image to a viewer whose level includes it (control)', async () => {
    expect(await serve('description', img(PG) + img(R), allBrowsingLevelsFlag, OTHER)).toContain(R);
  });

  it('serves no Pending, above-PG13 or flagged .com face image, at any viewer level', async () => {
    const text = img(FACE_PG) + img(FACE_PENDING) + img(FACE_R) + img(FACE_FLAGGED);
    for (const level of [sfwBrowsingLevelsFlag, allBrowsingLevelsFlag]) {
      const served = await serve('sfwDescription', text, level, OTHER);
      expect(served).toContain(FACE_PG);
      for (const key of [FACE_PENDING, FACE_R, FACE_FLAGGED]) expect(served).not.toContain(key);
    }
  });

  it('withholds an image above the cap when the level recompute after its link never ran', async () => {
    // The model's stored level is PG and stays PG after the link, as when the recompute that would
    // raise it threw: the cap must come from the image's rating, not the model's level.
    await h.pg.exec(`INSERT INTO "Model" (id, "nsfwLevel") VALUES (${MODEL}, 1)`);
    await linkModelDescriptionImages({
      modelId: MODEL,
      ownerId: OWNER,
      editorId: OWNER,
      written: { description: img(PG) + img(R_STALE) },
    });
    expect((await direct`SELECT "nsfwLevel" FROM "Model"`).rows).toEqual([{ nsfwLevel: 1 }]);
    const served = await serve('description', img(PG) + img(R_STALE), sfwBrowsingLevelsFlag, OTHER);
    expect(served).toContain(PG);
    expect(served).not.toContain(R_STALE);
  });

  // After a transfer the stored description still names the previous owner's rows: a save by the
  // new owner keeps their links, and still drops one whose url it removed.
  it.each([
    ['keeps a link the text still names', img(OWN_ROW), [1]],
    ['drops one whose url was removed', '<p>none</p>', []],
  ])('after a transfer, a save by the new owner %s', async (_, description, kept) => {
    await connect([1]);
    await linkModelDescriptionImages({
      modelId: MODEL,
      ownerId: OTHER,
      editorId: OTHER,
      written: { description },
      stored: { description: img(OWN_ROW) },
    });
    const rows =
      await direct`SELECT "imageId" FROM "ImageConnection" WHERE "entityId" = ${MODEL} AND "imageId" = 1`;
    expect(rows.rows.map((r) => (r as { imageId: number }).imageId)).toEqual(kept);
  });

  // The model's minor flag reaches its description images at serve time, as the gallery's sync
  // reaches its post images: a row scanned before the flag, or reused, has minor = false.
  it.each([
    ['a minor model withholds its mature image', true, R, false],
    ['a non-minor model serves it', false, R, true],
    ['a minor model serves its PG image', true, PG, true],
  ])('%s from a mature reader', async (_, minor, image, shown) => {
    await h.pg.exec(`INSERT INTO "Model" (id, "nsfwLevel", minor) VALUES (${MODEL}, 5, ${minor})`);
    const served = await serve('description', img(image), allBrowsingLevelsFlag, OTHER);
    expect(served.includes(image)).toBe(shown);
  });
});
