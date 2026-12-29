import { arrayMove } from '@dnd-kit/sortable';
import type { RouterOutput } from '~/types/router';
import { UNTITLED_SONG } from '~/components/Music/song-card.constants';
import { songTitle } from '~/server/services/audio-scan/song-title';
import {
  SHOWCASE_SONGS,
  type VersionShowcaseSite,
} from '~/shared/constants/version-showcase.constants';
import { MediaType } from '~/shared/utils/prisma/enums';
import { isComSafeLevel } from '~/shared/utils/model-sfw-face';
import { parseCivitaiImageId } from '~/utils/civitai-url';

export type EditorData = RouterOutput['versionShowcase']['getEditor'];

export type ShowcaseKind = 'audio' | 'visuals';

export type Item = {
  imageId: number;
  source: 'Owner' | 'Community';
  excluded: boolean;
  url?: string;
  type?: string;
  metadata?: unknown;
  hash?: string | null;
  nsfwLevel?: number;
  author?: string | null;
};

export const siteLabel: Record<VersionShowcaseSite, string> = {
  com: 'civitai.com',
  red: 'civitai.red',
};

/** The other site, when only it is curated: this site then serves that showcase. */
export function inheritedSite(
  data: Pick<EditorData, 'rows'>,
  site: VersionShowcaseSite
): VersionShowcaseSite | null {
  const other: VersionShowcaseSite = site === 'com' ? 'red' : 'com';
  const curated = (s: VersionShowcaseSite) => data.rows.some((row) => row.site === s);
  return !curated(site) && curated(other) ? other : null;
}

/**
 * Whether "Make cover" is offered: an image or video showing on the latest published version and
 * rated for the site.
 */
export function canBeCover(
  data: Pick<EditorData, 'isLatestPublished'>,
  site: VersionShowcaseSite,
  item: Item
) {
  return (
    data.isLatestPublished &&
    !item.excluded &&
    !!item.url &&
    !isSong(item) &&
    (site !== 'com' || item.nsfwLevel === undefined || isComSafeLevel(item.nsfwLevel))
  );
}

export const isSong = (item: Item) => item.type === MediaType.audio;

export const itemName = (item: Item) =>
  isSong(item)
    ? songTitle(item.metadata) ?? UNTITLED_SONG
    : `${item.type ?? 'image'} ${item.imageId}`;

/** An image from a feed or a pasted link. The save decides whose it is from the database. */
export const feedItem = (image: {
  id: number;
  url: string | null;
  type: string;
  metadata: unknown;
  hash: string | null;
  nsfwLevel: number;
  user: { username?: string | null };
}): Item => ({
  imageId: image.id,
  source: 'Community',
  excluded: false,
  url: image.url ?? undefined,
  type: image.type,
  metadata: image.metadata,
  hash: image.hash,
  nsfwLevel: image.nsfwLevel,
  author: image.user.username,
});

/**
 * The order an audio version's showcase saves in. The site serves only the first `CAROUSEL_LIMIT`
 * of one mixed list, and some readers take its first item as the picture: so an image leads, and
 * the songs the page lists come before the other images. Items taken out are served nowhere: last.
 */
export function mixedShowcaseOrder(items: Item[]): Item[] {
  const shown = items.filter((item) => !item.excluded);
  const songs = shown.filter(isSong);
  const visuals = shown.filter((item) => !isSong(item));
  return [
    ...visuals.slice(0, 1),
    ...songs.slice(0, SHOWCASE_SONGS),
    ...visuals.slice(1),
    ...songs.slice(SHOWCASE_SONGS),
    ...items.filter((item) => item.excluded),
  ];
}

/** The site's list as the carousel orders it: positioned items, then the rest in today's order. */
export function buildShowcaseItems(data: EditorData, site: VersionShowcaseSite): Item[] {
  const source = inheritedSite(data, site) ?? site;
  const rows = data.rows.filter((row) => row.site === source);
  const rowById = new Map(rows.map((row) => [row.imageId, row]));
  const owner: Item[] = data.ownerImages.map((image) => ({
    imageId: image.id,
    source: 'Owner',
    excluded: !!rowById.get(image.id)?.excluded,
    url: image.url,
    type: image.type,
    metadata: image.metadata,
    hash: image.hash,
    nsfwLevel: image.nsfwLevel,
    author: data.modelUsername,
  }));
  const community: Item[] = data.community
    .filter((image) => image.site === source && (site !== 'com' || isComSafeLevel(image.nsfwLevel)))
    .map((image) => ({
      imageId: image.id,
      source: 'Community',
      excluded: false,
      url: image.url,
      type: image.type,
      metadata: image.metadata,
      nsfwLevel: image.nsfwLevel,
      author: image.authorUsername,
    }));
  const all = [...owner, ...community];
  const position = (item: Item) => rowById.get(item.imageId)?.position ?? null;
  const positioned = all
    .filter((item) => position(item) !== null)
    .sort((a, b) => (position(a) as number) - (position(b) as number));
  return [...positioned, ...all.filter((item) => position(item) === null)];
}

export type Draft = { items: Item[]; cover: number | null };

/** The cover shows first whatever its position, so the list keeps it there. */
const coverFirst = ({ items, cover }: Draft): Draft => ({
  items: [
    ...items.filter((item) => item.imageId === cover),
    ...items.filter((item) => item.imageId !== cover),
  ],
  cover,
});

/** A site's showcase before any edit. Only the latest version's showcase holds the model's cover. */
export const savedDraft = (data: EditorData, site: VersionShowcaseSite): Draft =>
  coverFirst({
    items: buildShowcaseItems(data, site),
    cover: data.isLatestPublished ? data.covers[site] : null,
  });

export const isPicked = (draft: Draft, imageId: number) =>
  draft.items.some((item) => item.imageId === imageId && !item.excluded);

/** Adds an item at the end, or brings back one of the creator's own that was taken out. */
export const addPick = (draft: Draft, item: Item): Draft =>
  isPicked(draft, item.imageId)
    ? draft
    : {
        ...draft,
        items: [
          ...draft.items.filter((row) => row.imageId !== item.imageId),
          {
            ...(draft.items.find((row) => row.imageId === item.imageId) ?? item),
            excluded: false,
          },
        ],
      };

/** The creator's own items stay in the list as excluded: the site lists any it has no row for. */
export const removePick = (draft: Draft, imageId: number): Draft => ({
  items: draft.items.flatMap((item) =>
    item.imageId !== imageId ? [item] : item.source === 'Owner' ? [{ ...item, excluded: true }] : []
  ),
  cover: draft.cover === imageId ? null : draft.cover,
});

export const movePick = (draft: Draft, activeId: number, overId: number): Draft => {
  const index = (id: number) => draft.items.findIndex((item) => item.imageId === id);
  return coverFirst({ ...draft, items: arrayMove(draft.items, index(activeId), index(overId)) });
};

export const setCover = (draft: Draft, cover: number | null): Draft =>
  coverFirst({ ...draft, cover });

export const draftRows = (draft: Draft, makesAudio: boolean) =>
  (makesAudio ? mixedShowcaseOrder(draft.items) : draft.items).map((item, position) => ({
    imageId: item.imageId,
    position,
    excluded: item.excluded,
  }));

/** The image id in a pasted link to an image on the site, or a bare number. */
export function parseImageId(value: string) {
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return parseCivitaiImageId(trimmed) ?? null;
}
