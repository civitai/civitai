import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as FliptClient from '~/server/flipt/client';

/**
 * The owner view of a model description, held to feed-go's corpus
 * (apps/feed-go/testdata/golden/description-owner.json): for each case, servedModelDescriptions
 * over the case's statement rows, called as getModelsWithVersions calls it for a signed-in viewer
 * who owns the model, must serve the case's `served` text. feed-go's descowner_test.go holds its
 * port (FEED_GO_V1_MODELS_SERVE_DESCRIPTION_OWNER) to the same texts, or to the page's hand-back for
 * a case marked `handedBack`. On a mismatch the message carries `OWNER-ACTUAL <case> <text>`.
 */

// The reader filter applies: `model-description-media-raw` off.
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return { ...actual, isFlipt: vi.fn(async () => false) };
});

const { servedModelDescriptions } = await import(
  '~/server/services/model-description-images.service'
);

type Row = Record<string, unknown> & { entityId: number };
type Corpus = {
  owner: number;
  model: number;
  browsingLevel: number;
  rowDefaults: Record<string, unknown>;
  cases: {
    name: string;
    text: string;
    rows: Record<string, unknown>[];
    served: string;
    handedBack: boolean;
  }[];
};

const corpus: Corpus = JSON.parse(
  readFileSync(join(process.cwd(), 'apps/feed-go/testdata/golden/description-owner.json'), 'utf8')
);

describe('feed-go description owner view parity', () => {
  it('reads the corpus', () => {
    // Fewer cases means the file or its shape moved: a vacuous pass otherwise.
    expect(corpus.cases.length).toBeGreaterThanOrEqual(8);
  });

  it.each(corpus.cases.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const rows: Row[] = c.rows.map((r) => ({ ...corpus.rowDefaults, ...r } as Row));
    let statements = 0;
    dbMock.dbRead.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const sql = Prisma.sql(strings, ...values);
      if (!sql.text.includes('FROM "ImageConnection"')) throw new Error(`unexpected: ${sql.text}`);
      statements++;
      return rows.filter((r) => sql.values.includes(r.entityId));
    }) as never);
    const [served] = await servedModelDescriptions(
      [{ id: corpus.model, ownerId: corpus.owner, field: 'description', text: c.text }],
      {
        userId: corpus.owner,
        isModerator: undefined,
        reportListed: { userId: corpus.owner, seesReportListed: false },
        browsingLevel: corpus.browsingLevel,
      }
    );
    expect(statements, `${c.name}: one statement`).toBe(1);
    expect(served, `OWNER-ACTUAL ${c.name} ${JSON.stringify(served)}`).toBe(c.served);
  });
});
