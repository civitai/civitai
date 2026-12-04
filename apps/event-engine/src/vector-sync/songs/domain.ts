import { config } from '@/config';
import type { Domain } from '../domain/sync';
import { songVectorStore } from './collection';
import { getSongDocs, SONG_WHERE, type SongPayload } from './source';

/**
 * Songs change through the site's search.update Outbox rows (entity `Song`), not CDC: every image
 * upload streams through postgres.Image. The walk catches what no Outbox row names (a lyrics
 * verdict landing, a scheduled post going live, an owner ban).
 */
export const SONG_REFRESH = { everyMs: 15 * 60_000, batch: 500, startupDelayMs: 2 * 60_000 };

export const songDomain: Domain<SongPayload> = {
  name: 'song',
  table: 'Image',
  where: SONG_WHERE,
  getDocs: getSongDocs,
  topics: [],
  refFromEvent: () => null,
  cdcTables: [],
  outboxEntity: 'Song',
  store: songVectorStore,
  refresh: SONG_REFRESH,
  alias: () => config.vectorSync.songAlias,
};
