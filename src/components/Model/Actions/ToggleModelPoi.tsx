import { useModeratorModelToggle } from '~/components/Model/Actions/useModeratorModelToggle';
import { trpc } from '~/utils/trpc';

export function ToggleModelPoi({
  modelId,
  poi = false,
  children,
}: {
  modelId: number;
  poi?: boolean;
  children: (args: { onClick: () => void; isLoading: boolean }) => React.ReactElement;
}) {
  const { mutate, isPending: isLoading } = trpc.model.setPoi.useMutation(
    useModeratorModelToggle<{ id: number; poi: boolean }>({
      modelId,
      getSuccessMessage: (request) => (request.poi ? 'Model set as POI' : 'Model unset as POI'),
      errorTitle: 'Failed to update model',
    })
  );
  const onClick = () => mutate({ id: modelId, poi: !poi });
  return children({ onClick, isLoading });
}
