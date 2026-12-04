import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import {
  hydrateSubListingCards,
  readStoreSubListingsOfParents,
  type projectSubListingCard,
} from '~/server/services/blocks/app-sub-listing-store.service';

const PG = 1;
const BLOB = 'https://orchestration.civitai.com/v2/consumer/blobs/AbC123.jpeg?sig=x&exp=y';
const PUBLIC = 'https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/abc/width=450/1.jpeg';

type Row = Parameters<typeof projectSubListingCard>[0];
const row: Row = {
  id: 'asl_callsite_01',
  title: 'Callsite Item',
  tagline: null,
  sub_path: 'item-path',
  content_rating: 'g',
  author_user_id: 12,
  author_username: 'author',
  author_image: null,
  parent_id: 'apl_callsite_parent_01',
  parent_slug: 'callsite-parent',
  parent_name: 'Callsite Parent',
  parent_kind: 'onsite',
  parent_category: null,
  parent_content_rating: 'g',
  parent_cover_url: 'sub-parent-cover-r4',
  parent_cover_nsfw_level: PG,
  parent_cover_ingestion: 'Scanned',
  parent_cover_needs_review: null,
  parent_cover_poi: false,
  parent_cover_minor: false,
  parent_cover_tos_violation: false,
  parent_cover_acceptable_minor: false,
  parent_cover_blocked_for: null,
  parent_cover_model_restricted: false,
  parent_icon_url: 'sub-parent-icon-y6',
  parent_icon_nsfw_level: PG,
  parent_icon_ingestion: 'Scanned',
  parent_icon_needs_review: null,
  parent_icon_poi: false,
  parent_icon_minor: false,
  parent_icon_tos_violation: false,
  parent_icon_acceptable_minor: false,
  parent_icon_blocked_for: null,
  parent_icon_model_restricted: false,
  parent_link_template: null,
  image_url: 'sub-item-image-u8',
  image_nsfw_level: PG,
  image_ingestion: 'Scanned',
  image_needs_review: null,
  image_poi: false,
  image_minor: false,
  image_tos_violation: false,
  image_acceptable_minor: false,
  image_blocked_for: null,
  image_model_restricted: false,
  image_public: true,
};

const dbReturning = (rows: unknown[]) =>
  ({ $queryRaw: vi.fn(async () => rows) } as unknown as Pick<PrismaClient, '$queryRaw'>);

describe('store sub-listing reads omit orchestrator media links from the title and tagline', () => {
  it('a store card reads a linked title and tagline as ""', async () => {
    const linked = { ...row, title: `see ${BLOB}`, tagline: BLOB };
    const cards = await hydrateSubListingCards(dbReturning([linked]), [row.id], {
      redCapable: false,
    });
    expect(cards.get(row.id)).toMatchObject({ name: '', tagline: '' });
  });

  it('the listing stream read redacts the same way', async () => {
    const linked = { ...row, title: BLOB, tagline: 'fine', parent_listing_id: row.parent_id };
    const [out] = await readStoreSubListingsOfParents(dbReturning([linked]), [row.parent_id]);
    expect([out.title, out.tagline]).toEqual(['', 'fine']);
  });

  it('control: plain text and a public image link are unchanged', async () => {
    const plain = { ...row, title: 'Callsite Item', tagline: `art at ${PUBLIC}` };
    const cards = await hydrateSubListingCards(dbReturning([plain]), [row.id], {
      redCapable: false,
    });
    expect(cards.get(row.id)).toMatchObject({ name: 'Callsite Item', tagline: `art at ${PUBLIC}` });
  });
});

describe('the read-model serving path', () => {
  it('serves a linked title and tagline as "", and plain ones unchanged', async () => {
    const { servedSubListingCardOf } = await import(
      '~/server/services/blocks/app-listings-read-model-shadow.service'
    );
    const card = {
      id: 'asl_rm_01',
      name: BLOB,
      tagline: 'plain',
      kind: 'onsite',
      category: null,
      contentRating: 'g',
      coverUrl: null,
      creator: { id: 12, username: 'author', image: null },
      parent: { id: 'apl_p', slug: 'p', name: 'P', iconUrl: null },
      runHref: '/apps/run/p/x',
    } as unknown as Parameters<typeof servedSubListingCardOf>[0];
    expect(servedSubListingCardOf(card)).toMatchObject({ name: '', tagline: 'plain' });
  });
});
