import type { PrismaClient } from '@prisma/client';
import type { BareNotification } from '~/server/notifications/base.notifications';
import type { ModelFaceSite } from '~/shared/utils/model-sfw-face';

export type DetailFetcherContext = {
  db: PrismaClient;
  /** The reader's site and whether their browsing level admits a .com face (`servedModelFace`). */
  site: ModelFaceSite;
  showSfwFace: boolean;
  /** The reader's browsing level; content it excludes is named as hidden. Absent means hidden. */
  browsingLevel?: number;
};

export function createDetailFetcher(fetcher: {
  types: string[];
  fetcher: (notifications: BareNotification[], ctx: DetailFetcherContext) => Promise<void>;
}) {
  return fetcher;
}
