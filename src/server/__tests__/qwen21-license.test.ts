import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getBaseModelLicence, isNonCommercialBaseModel } from '@civitai/shared/basemodel2';
import { NC_EARNINGS_NOTICE } from '~/shared/constants/nc-earnings-notice.constants';

const NAME = 'Qwen-Image-2.1 Civitai Generation License';
const PATH = '/content/licenses/qwen-image-2-1-generation-license';

describe('Qwen 2.1 licence', () => {
  it("is Civitai's commercial generation licence", () => {
    const license = getBaseModelLicence('Qwen 2.1');
    expect(license?.name).toBe(NAME);
    expect(license?.url).toBe(`https://civitai.com${PATH}`);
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
