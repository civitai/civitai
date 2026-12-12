import { useHiddenLandingSections } from '~/components/Model/Landing/useHiddenLandingSections';
import { useModelQueryParams } from '~/components/Model/model.utils';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';

/** Whether /models shows its landing sections above All models (not for a user's models or a semantic search). */
export function useShowModelsLanding() {
  const features = useFeatureFlags();
  const { username, query } = useModelQueryParams();
  const { allHidden } = useHiddenLandingSections();
  return (
    !!features.modelsLanding && !allHidden && !username && !(features.modelFeedSearch && query)
  );
}
