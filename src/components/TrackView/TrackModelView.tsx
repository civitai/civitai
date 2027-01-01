import { useMemo } from 'react';
import { TrackView } from '~/components/TrackView/TrackView';
import { getModelViewSource } from '~/components/TrackView/model-view-source';

export function TrackModelView({ modelId }: { modelId: number }) {
  // Stable per model: a new object would restart TrackView's timer on every render.
  const details = useMemo(() => {
    const source = getModelViewSource(modelId);
    return source ? { source } : undefined;
  }, [modelId]);

  return <TrackView entityId={modelId} entityType="Model" type="ModelView" details={details} />;
}
