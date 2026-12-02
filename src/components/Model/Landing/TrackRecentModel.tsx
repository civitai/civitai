import { useEffect } from 'react';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { trackRecentModel } from '~/store/recent-models.store';

/** Records a model page view for the /models landing's Recently viewed row. */
export function TrackRecentModel({ modelId }: { modelId: number }) {
  const { modelsLanding } = useFeatureFlags();
  useEffect(() => {
    if (modelsLanding) trackRecentModel(modelId);
  }, [modelId, modelsLanding]);
  return null;
}
