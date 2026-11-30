import { describe, expect, it } from 'vitest';
import type {
  CatalogApprovedRequest,
  CatalogReadDeps,
} from '~/server/registry-adapter/catalog-source';
import { readCatalog, readDocStreamApps } from '~/server/registry-adapter/catalog-source';
import { collectionFamily } from '~/server/registry-adapter/doc-streams';
import type { CatalogApp, DocStreamApp } from '~/server/registry-adapter/entities';
import { buildEntities } from '~/server/registry-adapter/entities';
import { APP_RELEASE_SCHEMA } from '~/server/registry-adapter/urn';

/**
 * The registry adapter derives an app's majors from the approved history AS OF the block it read
 * (`manifestHistoryAsOf`, the rule the store stamps and serves by), and reads that history only
 * after the block, so the history cannot be older than the block it is cut at.
 */

const obj = (properties: Record<string, unknown>) => ({ type: 'object', properties });
const S1 = obj({ title: { type: 'string', maxLength: 80 } });
const S2 = obj({ title: { type: 'string', maxLength: 300 } });
const manifest = (schema: unknown) => ({
  blockId: 'fern-board',
  storage: { collections: { cards: { visibility: 'private', schema } } },
});
const day = (d: number, h = 0) => new Date(Date.UTC(2026, 9, d, h));
const release = (id: string, schema: unknown, d: number) => ({
  id,
  version: `1.0.${d}`,
  manifest: manifest(schema),
  bundleSha256: null,
  commitSha: null,
  sourceCommit: null,
  reviewedAt: day(d),
});

const app = (
  updatedAt: Date | null | undefined
): DocStreamApp & {
  block: NonNullable<DocStreamApp['block']>;
} => ({
  listing: { contentRating: 'pg' },
  block: {
    id: 'ab_FAMILY_5101',
    blockId: 'fern-board',
    version: '1.0.2',
    status: 'approved',
    contentRating: 'pg',
    manifest: manifest(S2),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  },
  // The block was read at S2 (day 2); the history, read a moment later, already holds the next
  // approval (S1, day 3). Counted, it reads S1 → S2 → S1 → S2: two mints that never were.
  approved: [release('pubreq_a', S1, 1), release('pubreq_b', S2, 2), release('pubreq_c', S1, 3)],
});
const REF = { slug: 'fern-board', collection: 'cards', major: 1 };

describe('collectionFamily: the history as of the block it was read with', () => {
  it('🔴 an approval reviewed after the block’s revision is not in its history', () => {
    expect(collectionFamily(app(day(2, 12)), REF)?.currentMajor).toBe(2);
  });

  it('control: with no revision there is no cut, and the newer approval reads as two extra mints', () => {
    expect(collectionFamily(app(undefined), REF)?.currentMajor).toBe(4);
    expect(collectionFamily(app(null), REF)?.currentMajor).toBe(4);
  });
});

describe('buildEntities: releases as of the block', () => {
  const catalogApp = (updatedAt: Date | undefined): CatalogApp => {
    const a = app(updatedAt);
    return {
      listing: {
        slug: 'fern-board',
        kind: 'onsite',
        name: 'Fern Board',
        tagline: null,
        category: null,
        contentRating: 'pg',
        iconUrl: null,
        creatorUsername: 'maker-f',
        externalUrl: null,
        sourceRepoUrl: null,
        forkOf: null,
      },
      block: a.block,
      approved: a.approved,
    };
  };
  const releaseUrns = (updatedAt: Date | undefined) =>
    (
      buildEntities([catalogApp(updatedAt)], { baseUrl: 'https://site.example' }).get(
        APP_RELEASE_SCHEMA
      ) ?? []
    ).map((e) => e.urn);

  it('🔴 a release reviewed after the block’s revision (a backfilled W1 request) is still published, with the collections it had before the cut', () => {
    // `backfillPublishRequest` approves with reviewedAt = now() and never writes the block row.
    const backfilled = catalogApp(day(2, 12));
    backfilled.approved = [
      release('pubreq_a', S1, 1),
      { ...release('pubreq_backfill', S2, 5), version: '1.0.2' },
    ];
    const sets = buildEntities([backfilled], { baseUrl: 'https://site.example' });
    expect((sets.get(APP_RELEASE_SCHEMA) ?? []).map((e) => e.urn)).toEqual([
      'urn:apps.civitai.com:app/fern-board@1.0.1',
      'urn:apps.civitai.com:app/fern-board@1.0.2',
    ]);
    // The same bodies the uncut history gives (revision unknown: no cut).
    const uncut = catalogApp(undefined);
    uncut.approved = backfilled.approved;
    expect(buildEntities([backfilled], { baseUrl: 'https://site.example' })).toEqual(
      buildEntities([uncut], { baseUrl: 'https://site.example' })
    );
  });

  it('control: with no revision every approval is a release, as before', () => {
    expect(releaseUrns(undefined)).toHaveLength(3);
  });
});

describe('the adapter reads the block before its history', () => {
  const block = app(day(2, 12)).block;
  const approvedRows: CatalogApprovedRequest[] = [
    { ...release('pubreq_a', S1, 1), appBlockId: block.id },
  ];

  it('🔴 readCatalog asks for the history only once the blocks have been read', async () => {
    const order: string[] = [];
    let releaseBlocks: () => void = () => undefined;
    const deps: CatalogReadDeps = {
      resolveScope: async () => 'full',
      listPage: async () => ({
        items: [
          {
            id: 'apl_family',
            slug: 'fern-board',
            kind: 'onsite',
            name: 'Fern Board',
            tagline: null,
            category: null,
            contentRating: 'pg',
            creatorUsername: 'maker-f',
            appBlockId: block.id,
            externalUrl: null,
          },
        ],
      }),
      loadBlocks: () =>
        new Promise((resolve) => {
          order.push('blocks:start');
          releaseBlocks = () => {
            order.push('blocks:done');
            resolve([block]);
          };
        }),
      loadApproved: async () => {
        order.push('approved:start');
        return approvedRows;
      },
      loadSourceRepoUrls: async () => new Map(),
      loadForkParents: async () => new Map(),
      loadIconUrls: async () => new Map(),
    };
    const read = readCatalog(deps);
    // Let every microtask run: a history read issued beside the block read would start now.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(order).toEqual(['blocks:start']);
    releaseBlocks();
    const apps = await read;
    expect(order).toEqual(['blocks:start', 'blocks:done', 'approved:start']);
    expect(apps.map((a) => a.block?.updatedAt)).toEqual([day(2, 12)]);
  });

  it('invariant guard (already so before this change): readDocStreamApps reads the blocks first too', async () => {
    const order: string[] = [];
    await readDocStreamApps({
      loadResolvableBlocks: async () => {
        order.push('blocks');
        return [{ ...block, listingContentRating: 'pg' }];
      },
      loadApproved: async () => {
        order.push('approved');
        return approvedRows;
      },
    });
    expect(order).toEqual(['blocks', 'approved']);
  });
});
