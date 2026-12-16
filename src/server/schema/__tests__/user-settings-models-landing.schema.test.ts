import { describe, expect, it } from 'vitest';
import { setUserSettingsInput } from '~/server/schema/user.schema';
import { splitSettingsPatch } from '~/server/services/user.service';

describe('settings.modelsLanding', () => {
  it('writes an empty list, so showing every section again sticks', () => {
    const parsed = setUserSettingsInput.parse({ modelsLanding: { hidden: [] } });
    expect(splitSettingsPatch(parsed).set).toEqual({ modelsLanding: { hidden: [] } });
  });

  it('takes only /models sections', () => {
    expect(setUserSettingsInput.safeParse({ modelsLanding: { hidden: ['rising'] } }).success).toBe(
      false
    );
  });
});

describe('settings.musicLanding', () => {
  it('writes the hidden /music sections, apart from /models', () => {
    const parsed = setUserSettingsInput.parse({
      musicLanding: { hidden: ['featured', 'recent', 'rising'] },
    });
    expect(splitSettingsPatch(parsed).set).toEqual({
      musicLanding: { hidden: ['featured', 'recent', 'rising'] },
    });
  });

  it('rejects a section /music does not have', () => {
    expect(setUserSettingsInput.safeParse({ musicLanding: { hidden: ['hot'] } }).success).toBe(
      false
    );
  });
});
