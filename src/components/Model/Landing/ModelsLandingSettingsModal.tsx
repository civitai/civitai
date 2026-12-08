import { LandingSectionsSettingsModal } from '~/components/Landing/LandingSectionsSettingsModal';
import {
  MODELS_LANDING_SECTION_LABELS,
  MODELS_LANDING_SECTIONS,
} from '~/shared/constants/models-landing.constants';

export default function ModelsLandingSettingsModal() {
  return (
    <LandingSectionsSettingsModal
      settingKey="modelsLanding"
      sections={MODELS_LANDING_SECTIONS}
      labels={MODELS_LANDING_SECTION_LABELS}
      allDescription="The rows above All models."
    />
  );
}
