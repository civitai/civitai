import { useEffect } from 'react';
import { useHiddenLandingSections } from '~/components/Model/Landing/useHiddenLandingSections';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { trackRecentModel } from '~/store/recent-models.store';

/** Records a model page view for the /models landing's Recently viewed row. */
export function TrackRecentModel({ modelId }: { modelId: number }) {
  const { modelsLanding } = useFeatureFlags();
  const { isShown } = useHiddenLandingSections();
  const track = modelsLanding && isShown('recent');
  useEffect(() => {
    if (track) trackRecentModel(modelId);
  }, [modelId, track]);
  return null;
}
