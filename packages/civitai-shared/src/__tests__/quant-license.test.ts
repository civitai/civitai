import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { baseModelRecords } from '../basemodel.constants';
import { isQuantBaseAllowed, quantNotice } from '../quant-license';

describe('quant licenses', () => {
  it('allows only the two Z-Image base models', () => {
    const allowed = baseModelRecords.map((r) => r.name).filter(isQuantBaseAllowed);
    expect(allowed.sort()).toEqual(['ZImageBase', 'ZImageTurbo']);
  });

  it.each(['SDXL 1.0', 'Other', 'Not A Base Model', '', null, undefined])(
    'refuses %s',
    (baseModel) => {
      expect(isQuantBaseAllowed(baseModel)).toBe(false);
      expect(quantNotice(baseModel, { from: 'fp16', to: 'int8' })).toBeNull();
    }
  );

  it.each(['ZImageBase', 'ZImageTurbo'])('gives %s its notice and license copy', (baseModel) => {
    const notice = quantNotice(baseModel, { from: 'bf16', to: 'int8' });
    expect(`${notice?.before}${notice?.license.name}${notice?.after}`).toBe(
      'Modified by Civitai: this file was converted from the original bf16 to int8. License: Apache 2.0.'
    );
    const repoRoot = resolve(__dirname, '../../../..');
    expect(existsSync(`${repoRoot}/public${notice?.filePath}`)).toBe(true);
  });
});
