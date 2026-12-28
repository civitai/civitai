import { sql } from '@civitai/db/kysely';
import { dbRead } from '$lib/server/db';
import { getEntityCovers, type CsamHoldRow } from '$lib/server/csam-holds.queries';
import type { AppealCoverImage } from '$lib/server/minor-hash.service';
import { commentParents } from '$lib/server/user-account.service';
import {
  getProfilePictures,
  getProfiles,
  type ProfileMedia,
} from '$lib/server/user-lookup.service';
import type { HoldContext, HoldParent, HoldProfile, HoldSong } from './hold-context';
import { holdsCsamReview } from '$lib/server/held-media';
import { blankCover, listWithheldIds } from '$lib/server/retracted-media';

type HoldRef = Pick<CsamHoldRow, 'id' | 'entityType' | 'entityId'>;

const toTile = (media: ProfileMedia, caption: string): AppealCoverImage | null =>
  media.id === undefined
    ? null
    : {
        id: media.id,
        url: media.url,
        type: media.type ?? undefined,
        nsfwLevel: media.nsfwLevel ?? 0,
        minor: media.minor ?? false,
        acceptableMinor: media.acceptableMinor ?? false,
        caption,
      };

async function profileContexts(userIds: number[]): Promise<Map<number, HoldProfile>> {
  const [profiles, avatars] = await Promise.all([
    getProfiles(userIds),
    getProfilePictures(userIds),
  ]);
  const found = new Map<number, HoldProfile>();
  for (const userId of userIds) {
    const profile = profiles.get(userId);
    const avatar = avatars.get(userId);
    if (!profile && !avatar) continue;
    const tiles = [
      avatar && toTile(avatar, 'Avatar'),
      profile?.coverImage && toTile(profile.coverImage, 'Cover'),
      profile?.sfwCoverImage && toTile(profile.sfwCoverImage, 'Cover (SFW)'),
    ].filter((tile): tile is AppealCoverImage => !!tile);
    found.set(userId, {
      bio: profile?.bio ?? null,
      message: profile?.message ?? null,
      sfwBio: profile?.sfwBio ?? null,
      sfwMessage: profile?.sfwMessage ?? null,
      location: profile?.location ?? null,
      // The SFW cover is often the same image as the cover.
      images: tiles.filter((tile, i) => tiles.findIndex((t) => t.id === tile.id) === i),
    });
  }
  return found;
}

type ParentRef = { type: string; id: number };
const parentKey = ({ type, id }: ParentRef) => `${type}:${id}`;

const idsOf = (refs: ParentRef[], type: string) => [
  ...new Set(refs.filter((r) => r.type === type).map((r) => r.id)),
];

/** Title and media for each parent, one read per type. A parent that cannot be read has no entry. */
async function parentDetails(refs: ParentRef[]): Promise<Map<string, HoldParent>> {
  const postIds = idsOf(refs, 'post');
  const modelIds = idsOf(refs, 'model');
  const imageIds = idsOf(refs, 'image');
  const articleIds = idsOf(refs, 'article');

  const [covers, posts, models, images, articles] = await Promise.all([
    getEntityCovers([
      ...postIds.map((id) => ({ type: 'Post', id })),
      ...modelIds.map((id) => ({ type: 'Model', id })),
    ]),
    postIds.length
      ? dbRead.selectFrom('Post').select(['id', 'title']).where('id', 'in', postIds).execute()
      : [],
    modelIds.length
      ? dbRead.selectFrom('Model').select(['id', 'name']).where('id', 'in', modelIds).execute()
      : [],
    imageIds.length
      ? dbRead
          .selectFrom('Image')
          .select([
            'id',
            'url',
            'nsfwLevel',
            sql<string>`type::text`.as('type'),
            'minor',
            'acceptableMinor',
          ])
          .where('id', 'in', imageIds)
          .execute()
      : [],
    articleIds.length
      ? dbRead
          .selectFrom('Article as a')
          .leftJoin('Image as i', 'i.id', 'a.coverId')
          .leftJoin('Image as b', 'b.id', 'a.bannerId')
          .select([
            'a.id',
            'a.title',
            'i.id as coverId',
            'i.url',
            'i.nsfwLevel',
            sql<string | null>`i.type::text`.as('type'),
            'i.minor',
            'i.acceptableMinor',
            'b.id as bannerId',
            'b.url as bannerUrl',
            'b.nsfwLevel as bannerNsfwLevel',
            sql<string | null>`b.type::text`.as('bannerType'),
            'b.minor as bannerMinor',
            'b.acceptableMinor as bannerAcceptableMinor',
          ])
          .where('a.id', 'in', articleIds)
          .execute()
      : [],
  ]);

  const found = new Map<string, HoldParent>();
  for (const { id, title } of posts) {
    const c = covers.get(`Post:${id}`);
    found.set(parentKey({ type: 'post', id }), {
      type: 'post',
      id,
      title,
      images: c?.images ?? [],
      imageTotal: c?.total ?? 0,
    });
  }
  for (const { id, name } of models) {
    const c = covers.get(`Model:${id}`);
    found.set(parentKey({ type: 'model', id }), {
      type: 'model',
      id,
      title: name,
      images: c?.images ?? [],
      imageTotal: c?.total ?? 0,
    });
  }
  for (const image of images)
    found.set(parentKey({ type: 'image', id: image.id }), {
      type: 'image',
      id: image.id,
      title: null,
      images: [image],
      imageTotal: 1,
    });
  for (const a of articles) {
    const own = [
      a.coverId !== null && a.url
        ? {
            id: a.coverId,
            url: a.url,
            nsfwLevel: a.nsfwLevel ?? 0,
            type: a.type ?? undefined,
            minor: a.minor ?? false,
            acceptableMinor: a.acceptableMinor ?? false,
          }
        : null,
      a.bannerId !== null && a.bannerId !== a.coverId && a.bannerUrl
        ? {
            id: a.bannerId,
            url: a.bannerUrl,
            nsfwLevel: a.bannerNsfwLevel ?? 0,
            type: a.bannerType ?? undefined,
            minor: a.bannerMinor ?? false,
            acceptableMinor: a.bannerAcceptableMinor ?? false,
          }
        : null,
    ].filter((image) => image !== null);
    found.set(parentKey({ type: 'article', id: a.id }), {
      type: 'article',
      id: a.id,
      title: a.title,
      images: own,
      imageTotal: own.length,
    });
  }
  return found;
}

/** A parent known only by its type and id: enough for a link when the thread points somewhere with no page we read. */
const bare = ({ type, id }: ParentRef): HoldParent => ({
  type,
  id,
  title: null,
  images: [],
  imageTotal: 0,
});

async function parentContexts(holds: HoldRef[]): Promise<Map<number, HoldParent>> {
  const threads = await commentParents(holds.map((h) => h.entityId));
  const refOf = (hold: HoldRef): ParentRef | null => threads.get(hold.entityId) ?? null;

  const refs = holds.flatMap((h) => refOf(h) ?? []);
  if (!refs.length) return new Map();
  const details = await parentDetails(refs);
  const parents = new Map<number, HoldParent>();
  for (const hold of holds) {
    const ref = refOf(hold);
    if (ref) parents.set(hold.id, details.get(parentKey(ref)) ?? bare(ref));
  }
  return parents;
}

type SongContext = { songs: Map<number, HoldSong>; withheld: Set<number>; failed: boolean };

/** A lyrics hold's entity id is its song's Image id. A song withheld from this moderator carries no
 *  url; a failing read or withheld check throws, and the caller marks every song unavailable. */
async function songContexts(
  imageIds: number[],
  withheld: (imageIds: number[]) => Promise<Iterable<number>>
): Promise<SongContext> {
  const rows = await dbRead
    .selectFrom('Image')
    .select(['id', 'url'])
    .where('id', 'in', imageIds)
    .where('type', '=', 'audio')
    .execute();
  const hidden = new Set(rows.length ? await withheld(rows.map((r) => r.id)) : []);
  return {
    songs: new Map(rows.filter((r) => !hidden.has(r.id)).map((r) => [r.id, r])),
    withheld: hidden,
    failed: false,
  };
}

/** Profile images and text, a comment's parent, or a lyrics hold's song, batched per type. Decoration:
 *  a failing read drops that context, not the page. `withheld` names the images withheld from this
 *  moderator (`restrictedImageAccess`). */
export async function getHoldContexts(
  holds: HoldRef[],
  { withheld }: { withheld: (imageIds: number[]) => Promise<Iterable<number>> }
): Promise<Map<number, HoldContext>> {
  const profileHolds = holds.filter((h) => h.entityType === 'UserProfile');
  const commentHolds = holds.filter((h) => h.entityType === 'CommentV3');
  const songHolds = holds.filter((h) => h.entityType === 'TrackLyrics');
  const noSongs: SongContext = { songs: new Map(), withheld: new Set(), failed: false };
  const [profiles, parents, songs] = await Promise.all([
    profileHolds.length
      ? profileContexts([...new Set(profileHolds.map((h) => h.entityId))]).catch((err) => {
          console.error('CSAM hold profiles failed', err);
          return new Map<number, HoldProfile>();
        })
      : new Map<number, HoldProfile>(),
    commentHolds.length
      ? parentContexts(commentHolds).catch((err) => {
          console.error('CSAM hold comment parents failed', err);
          return new Map<number, HoldParent>();
        })
      : new Map<number, HoldParent>(),
    songHolds.length
      ? songContexts([...new Set(songHolds.map((h) => h.entityId))], withheld).catch((err) => {
          console.error('CSAM hold songs failed', err);
          return { ...noSongs, failed: true };
        })
      : noSongs,
  ]);
  const none = {
    profile: null,
    parent: null,
    song: null,
    songWithheld: false,
    songUnavailable: false,
  };
  const contexts = new Map<number, HoldContext>();
  for (const h of profileHolds)
    contexts.set(h.id, { ...none, profile: profiles.get(h.entityId) ?? null });
  for (const h of commentHolds) contexts.set(h.id, { ...none, parent: parents.get(h.id) ?? null });
  for (const h of songHolds)
    contexts.set(h.id, {
      ...none,
      song: songs.songs.get(h.entityId) ?? null,
      songWithheld: songs.withheld.has(h.entityId),
      songUnavailable: songs.failed,
    });
  return contexts;
}

/** The holds with every image withheld from `viewer` sent without its key: the entity's media, the
 *  profile tiles and the comment parent's. The page's grant is not the CSAM review grant. */
export async function withheldHoldMedia<
  T extends { coverImages: AppealCoverImage[] } & HoldContext
>(holds: T[], viewer: App.Locals['user'] | undefined): Promise<T[]> {
  const media = (hold: T) => [
    ...hold.coverImages,
    ...(hold.profile?.images ?? []),
    ...(hold.parent?.images ?? []),
  ];
  const withheld = await listWithheldIds(
    holds.flatMap((hold) => media(hold).map((image) => image.id)),
    { csamReview: holdsCsamReview(viewer) },
    'csam-text-holds'
  );
  const shown = (images: AppealCoverImage[]): AppealCoverImage[] =>
    images.map((image) => (withheld.has(image.id) ? blankCover(image) : image));
  return holds.map((hold) => ({
    ...hold,
    coverImages: shown(hold.coverImages),
    profile: hold.profile && { ...hold.profile, images: shown(hold.profile.images) },
    parent: hold.parent && { ...hold.parent, images: shown(hold.parent.images) },
  }));
}
