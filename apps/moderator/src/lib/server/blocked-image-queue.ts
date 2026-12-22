import {
  dropBlockedImageDeleteQueue as dropBlockedImageDeleteQueueOn,
  restartBlockedImageDeleteClock as restartBlockedImageDeleteClockOn,
} from '@civitai/db-queries/blocked-image-queue';
import { dbWrite } from './db';

export const dropBlockedImageDeleteQueue = (imageId: number) =>
  dropBlockedImageDeleteQueueOn(dbWrite, [imageId]);

export const restartBlockedImageDeleteClock = (imageId: number) =>
  restartBlockedImageDeleteClockOn(dbWrite, [imageId]);
