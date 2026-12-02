import * as searchIndex from '~/server/search-index';
import type { JobContext } from './job';
import { createJob, UNRUNNABLE_JOB_CRON } from './job';
import { dbRead } from '~/server/db/client';
import { queueAllComicsForRefresh } from '~/server/search-index/comics.search-index';
import {
  queueAllSongsForRefresh,
  songsSearchIndex,
} from '~/server/search-index/songs.search-index';

const searchIndexSets = {
  models: searchIndex.modelsSearchIndex,
  users: searchIndex.usersSearchIndex,
  articles: searchIndex.articlesSearchIndex,
  collections: searchIndex.collectionsSearchIndex,
  bounties: searchIndex.bountiesSearchIndex,
  imageMetrics: searchIndex.imagesMetricsSearchIndex,
  imageMetricsUpdateMetrics: searchIndex.imagesMetricsSearchIndexUpdateMetrics,
  tools: searchIndex.toolsSearchIndex,
  comics: searchIndex.comicsSearchIndex,
  songs: songsSearchIndex,
};

type SearchIndexSetKey = keyof typeof searchIndexSets;

const cronTimeMap: Record<SearchIndexSetKey, string> = {
  models: '*/15 * * * *',
  // Hourly at :07. Username/profile search freshness budget is large
  // (typeahead tolerates an hour of staleness fine), and offsetting from
  // models's `*/15` (:00/:15/:30/:45) avoids both jobs firing on the same
  // minute and contending for the Meilisearch write lock.
  users: '7 * * * *',
  articles: '*/5 * * * *',
  collections: '*/10 * * * *',
  bounties: '*/5 * * * *',
  // Retired with the feeds Meilisearch (`metrics_images_v1`): unrunnable, so the scheduler never
  // fires them.
  imageMetrics: UNRUNNABLE_JOB_CRON,
  imageMetricsUpdateMetrics: UNRUNNABLE_JOB_CRON,
  tools: UNRUNNABLE_JOB_CRON,
  comics: '*/5 * * * *',
  songs: '*/5 * * * *',
};

const processorJobs = Object.entries(searchIndexSets)
  .map(([name, searchIndexProcessor]) => [
    createJob(
      `search-index-sync-${name}`,
      cronTimeMap[name as SearchIndexSetKey],
      async (e) => {
        const searchIndexSyncTime = await timedExecution(searchIndexProcessor.update, e);

        return {
          [name]: searchIndexSyncTime,
        };
      },
      {
        lockExpiration: 10 * 60,
      }
    ),
    createJob(
      `search-index-sync-${name}-reset`,
      UNRUNNABLE_JOB_CRON,
      async (e) => {
        const searchIndexSyncTime = await timedExecution(searchIndexProcessor.reset, e);
        return {
          [`${name}-reset`]: searchIndexSyncTime,
        };
      },
      {
        // 3hr lock. This can be a long-running job.
        lockExpiration: 180 * 60,
      }
    ),
  ])
  .flat();

/**
 * Every 15 minutes, off the comics sync's 5-minute marks: re-queues every comic, so a ban, hold or
 * image flag that changes no comic row still reaches the comics index within the next sync.
 */
const comicsSearchIndexRefreshJob = createJob(
  'search-index-comics-refresh',
  '3-59/15 * * * *',
  async () => ({ queued: await queueAllComicsForRefresh(dbRead) }),
  { lockExpiration: 10 * 60 }
);

/**
 * Hourly, off the sync's 5-minute marks: re-queues every song, so plays, likes, a ban or a hold
 * that changes no song row still reach the songs index.
 */
const songsSearchIndexRefreshJob = createJob(
  'search-index-songs-refresh',
  '11 * * * *',
  async () => ({ queued: await queueAllSongsForRefresh(dbRead) }),
  { lockExpiration: 10 * 60 }
);

export const searchIndexJobs = [
  ...processorJobs,
  comicsSearchIndexRefreshJob,
  songsSearchIndexRefreshJob,
];

async function timedExecution<T>(fn: (jobContext: JobContext) => Promise<T>, e: JobContext) {
  const start = Date.now();
  await fn(e);
  return Date.now() - start;
}
