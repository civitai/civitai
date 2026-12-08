import { describe, expect, it } from 'vitest';
import { setUserSettingsInput } from '~/server/schema/user.schema';
import { splitSettingsPatch } from '~/server/services/user.service';

describe('settings.modelsLanding', () => {
  it('writes an empty list, so showing every section again sticks', () => {
    const parsed = setUserSettingsInput.parse({ modelsLanding: { hidden: [] } });
    expect(splitSettingsPatch(parsed).set).toEqual({ modelsLanding: { hidden: [] } });
  });
});
