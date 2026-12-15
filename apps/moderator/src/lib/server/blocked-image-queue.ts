import {
  dropBlockedImageDeleteQueue as dropBlockedImageDeleteQueueOn,
  restartBlockedImageDeleteClock as restartBlockedImageDeleteClockOn,
} from '@civitai/db-queries/blocked-image-queue';
import { dbWrite } from './db';

/** The shared `dropBlockedImageDeleteQueue` for one image, on the primary. */
export const dropBlockedImageDeleteQueue = (imageId: number) =>
  dropBlockedImageDeleteQueueOn(dbWrite, [imageId]);

/** The shared `restartBlockedImageDeleteClock` for one image, on the primary. */
export const restartBlockedImageDeleteClock = (imageId: number) =>
  restartBlockedImageDeleteClockOn(dbWrite, [imageId]);
