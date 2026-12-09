import { LandingSectionsSettingsModal } from '~/components/Landing/LandingSectionsSettingsModal';
import {
  MUSIC_LANDING_SECTION_LABELS,
  MUSIC_LANDING_SECTIONS,
} from '~/components/Music/music-landing.constants';

export default function MusicLandingSettingsModal() {
  return (
    <LandingSectionsSettingsModal
      settingKey="musicLanding"
      sections={MUSIC_LANDING_SECTIONS}
      labels={MUSIC_LANDING_SECTION_LABELS}
      allDescription="The sections above All music."
    />
  );
}
