import { MultiSelect } from '@mantine/core';
import { SettingRow, SettingsSection } from '~/components/Account/SettingsLayout';
import { useBrowsingSettings } from '~/providers/BrowserSettingsProvider';
import { resetShowAllBaseModels } from '~/components/PreferredBaseModels/PreferredBaseModels';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { baseModelLineages } from '~/shared/constants/base-model-lineages';

const options = baseModelLineages.map((l) => ({ value: l.key, label: l.label }));

export function PreferredBaseModelsSetting() {
  const features = useFeatureFlags();
  const value = useBrowsingSettings((x) => x.preferredBaseModels);
  const setState = useBrowsingSettings((x) => x.setState);
  if (!features.preferredBaseModels) return null;

  return (
    <SettingsSection
      title="Preferred base models"
      description="Used as the Base model filter on Models, Images and model search when you haven't picked one there."
    >
      <SettingRow block>
        <MultiSelect
          aria-label="Preferred base models"
          placeholder={value.length ? undefined : 'All base models'}
          data={options}
          value={value}
          onChange={(preferredBaseModels) => {
            setState({ preferredBaseModels });
            // A new pick should show, even after "Show all" in this tab.
            resetShowAllBaseModels();
          }}
          searchable
          clearable
          maxValues={50}
        />
      </SettingRow>
    </SettingsSection>
  );
}
