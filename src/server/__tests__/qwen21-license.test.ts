import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { baseModelRecords, licenses as sharedLicenses } from '@civitai/shared/basemodel.constants';
import { baseModelLicenses, isNonCommercialBaseModel } from '~/server/common/constants';
import { NC_EARNINGS_NOTICE } from '~/shared/constants/nc-earnings-notice.constants';

const NAME = 'Qwen-Image-2.1 Civitai Generation License';
const PATH = '/content/licenses/qwen-image-2-1-generation-license';

describe('Qwen 2.1 licence', () => {
  const server = baseModelLicenses['Qwen 2.1'];
  const record = baseModelRecords.find((r) => r.name === 'Qwen 2.1');
  const shared = sharedLicenses.find((l) => l.id === record?.licenseId);

  it("is Civitai's commercial generation licence in both copies", () => {
    for (const license of [server, shared]) {
      expect(license?.name).toBe(NAME);
      expect(license?.url).toBe(`https://civitai.com${PATH}`);
      expect(license?.nonCommercial).toBeFalsy();
    }
    expect(shared?.notice).toBe(server?.notice);
    expect(isNonCommercialBaseModel('Qwen 2.1')).toBe(false);
  });

  it('links a content page that exists', () => {
    const file = join(process.cwd(), 'src/static-content', `${PATH.replace('/content/', '')}.md`);
    expect(existsSync(file), file).toBe(true);
  });

  it('is no longer in the non-commercial earnings notice', () => {
    expect(NC_EARNINGS_NOTICE['nc-recent'].baseModels).not.toContain('Qwen 2.1');
  });
});
