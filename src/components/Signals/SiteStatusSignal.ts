import { useSignalConnection, useSignalTopic } from '~/components/Signals/SignalsProvider';
import { SignalMessages, SignalTopic } from '~/server/common/enums';
import type { SiteStatusDot } from '~/shared/utils/site-status';
import { trpc } from '~/utils/trpc';

/** Pushes status.civitai.com dot changes into the footer's query (signed-in users only). */
export const useSiteStatusSignal = () => {
  const queryUtils = trpc.useUtils();
  useSignalTopic(SignalTopic.SiteStatus);
  useSignalConnection(SignalMessages.SiteStatusUpdate, (data: { dot: SiteStatusDot }) => {
    queryUtils.system.getSiteStatus.setData(undefined, { dot: data.dot });
  });
};
