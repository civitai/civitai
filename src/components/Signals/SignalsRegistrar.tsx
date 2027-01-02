import dynamic from 'next/dynamic';
import type { ImageIngestionStatus } from '~/shared/utils/prisma/enums';
import { useBuzzSignalUpdate } from '~/components/Buzz/useBuzz';
import { useCryptoDepositSignal } from '~/components/Signals/CryptoDepositSignal';
import { useReferralSignals } from '~/components/Referrals/ReferralSignals';
import {
  useChatMembersUpdatedSignal,
  useChatMessageDeletedSignal,
  useChatMessageReactionSignal,
  useChatMessageUpdatedSignal,
  useChatNewMessageSignal,
  useChatNewRoomSignal,
  useChatRoomUpdatedSignal,
} from '~/components/Chat/ChatSignals';
import { useNotificationSignal } from '~/components/Notifications/notifications.utils';
import { useSessionRefreshSignal } from '~/components/Signals/SessionRefreshSignal';
import { useSiteStatusSignal } from '~/components/Signals/SiteStatusSignal';
import { useSignalConnection } from '~/components/Signals/SignalsProvider';
import { useMetricSignalsListener } from '~/components/Signals/MetricSignalsRegistrar';
import { useSignalRegistry } from '~/components/Signals/signals-registry.store';
import { SignalMessages } from '~/server/common/enums';
import { imageStore, storeUpdateFromIngestionSignal } from '~/store/image.store';

const TrainingSignals = dynamic(
  () =>
    import('~/components/Signals/TrainingSignals').then((m) => ({ default: m.TrainingSignals })),
  { ssr: false }
);
const GenerationSignals = dynamic(
  () =>
    import('~/components/Signals/GenerationSignals').then((m) => ({
      default: m.GenerationSignals,
    })),
  { ssr: false }
);

export function SignalsRegistrar() {
  const groups = useSignalRegistry((s) => s.groups);

  useBuzzSignalUpdate();
  useSessionRefreshSignal();
  useSiteStatusSignal();

  useChatNewMessageSignal();
  useChatNewRoomSignal();
  useChatRoomUpdatedSignal();
  useChatMembersUpdatedSignal();
  useChatMessageDeletedSignal();
  useChatMessageUpdatedSignal();
  useChatMessageReactionSignal();

  useMetricSignalsListener();

  useSignalConnection(
    SignalMessages.ImageIngestionStatus,
    ({
      imageId,
      ingestion,
      blockedFor,
      nsfwLevel,
    }: {
      imageId: number;
      ingestion: ImageIngestionStatus;
      blockedFor?: string;
      nsfwLevel?: number;
    }) => {
      imageStore.setImage(
        imageId,
        storeUpdateFromIngestionSignal({ ingestion, blockedFor, nsfwLevel })
      );
    }
  );

  useNotificationSignal();

  useCryptoDepositSignal();

  useReferralSignals();

  return (
    <>
      {groups.has('training') && <TrainingSignals />}
      {groups.has('generation') && <GenerationSignals />}
    </>
  );
}
