import { openDialog } from '~/components/Dialog/openDialog';
import type { GenerationDisputeModalProps } from '~/components/GenerationDispute/GenerationDisputeModal';

export const openGenerationDisputeModal = (props: GenerationDisputeModalProps) =>
  openDialog(() => import('~/components/GenerationDispute/GenerationDisputeModal'), props, {
    id: 'generation-dispute',
  });
