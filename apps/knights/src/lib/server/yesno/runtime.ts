import { env } from '$env/dynamic/private';
import { KNIGHTS_GAME_SETTINGS as GAME } from '@civitai/shared/new-order';
import { storedSettings } from '../settings/runtime';
import { yesNoSettings, type YesNoSettings } from './config';
import { reportImageToMainApp } from './image-report';
import type { RatingReportSettings } from './rating-report';
import type { ReportDeps } from './report';
import { createTagReviewPort, type TagReviewPort } from './tag-writeback';

export const yesNoConfig = async (): Promise<YesNoSettings> =>
  yesNoSettings(await storedSettings());

/** The moderator app's tag write-back, with the credential scoped to it. */
export const tagReviewPort = (): TagReviewPort =>
  createTagReviewPort({
    endpoint: env.MODERATOR_APP_INTERNAL_URL || env.MODERATOR_APP_URL,
    token: env.KNIGHTS_TAG_REVIEW_TOKEN,
  });

/** The daily cap on image reports, 0 switching them off, and how many start a review. */
export const ratingReportSettings = async (): Promise<RatingReportSettings> => {
  const stored = await storedSettings();
  return {
    dailyCap: stored.reportDailyCap ?? GAME.reportDailyCap.default,
    threshold: stored.imageReportThreshold ?? GAME.imageReportThreshold.default,
  };
};

/** What a yes/no report needs: the report threshold, and the main-app filing for an image pull. */
export const reportDeps = async (): Promise<ReportDeps> => ({
  threshold: (await yesNoConfig()).reportThreshold,
  fileReport: reportImageToMainApp,
});
