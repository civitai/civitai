import type { BrowsingLevel } from '~/shared/constants/browsingLevel.constants';
import { browsingLevelLabels, browsingLevels } from '~/shared/constants/browsingLevel.constants';

export const SEARCH_UPLOAD_REFUSED_MESSAGE = "This image can't be used for search.";

/** The server's reason for a refused upload search, sent only when the viewer's filters refused it. */
export type SearchUploadRefusal = { code: string; nsfwLevel?: number };

/** The reason on a refused first page; nothing on a page that was not refused. */
export function pageUploadRefusal(
  page: { refused?: boolean; uploadRefusal?: SearchUploadRefusal } | undefined
) {
  return page?.refused === true ? page.uploadRefusal : undefined;
}

/**
 * A refused upload's title. Only a level the viewer's filters leave out is named: every other
 * refusal reads the same, so the box never says what a scan found.
 */
export function searchUploadRefusedTitle(refusal: SearchUploadRefusal | undefined) {
  const level = refusal?.code === 'refused_upload_level' ? refusal.nsfwLevel : undefined;
  if (level === undefined || !(browsingLevels as readonly number[]).includes(level))
    return SEARCH_UPLOAD_REFUSED_MESSAGE;
  const label = browsingLevelLabels[level as BrowsingLevel];
  return `This image is rated ${label}. Add ${label} to your filters to search with it.`;
}
