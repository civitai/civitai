import type { PrismaClient } from '@prisma/client';
import type { BareNotification } from '~/server/notifications/base.notifications';
import type { ModelFaceSite } from '~/shared/utils/model-sfw-face';

export type DetailFetcherContext = {
  db: PrismaClient;
  /** The reader's site and whether their browsing level admits a .com face (`servedModelFace`). */
  site: ModelFaceSite;
  showSfwFace: boolean;
  /** The reader's browsing level. Absent means it admits nothing. */
  browsingLevel?: number;
  /**
   * Email, push and digest: rendered once at send time. In the app the list re-reads the viewer's
   * level as it changes, so a fetcher may leave the level decision to it.
   */
  offSite?: boolean;
  /** In the app, the most this domain may be sent (`requestDomainBrowsingLevelCap`); absent, no cap. */
  domainCap?: number;
};

export function createDetailFetcher(fetcher: {
  types: string[];
  fetcher: (notifications: BareNotification[], ctx: DetailFetcherContext) => Promise<void>;
}) {
  return fetcher;
}
