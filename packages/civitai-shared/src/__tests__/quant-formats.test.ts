import { describe, expect, it } from 'vitest';
import { quantFormatsFor } from '../quant-formats';

describe('quantFormatsFor', () => {
  it.each([
    ['SDXL 1.0', ['int8_convrot', 'fp8']],
    ['Pony', ['int8_convrot', 'fp8']],
    ['Illustrious', ['int8_convrot', 'fp8']],
    ['NoobAI', ['int8_convrot', 'fp8']],
    ['SD 1.5', ['int8_convrot', 'fp8', 'nvfp4']],
    ['ZImageTurbo', ['int8_convrot', 'fp8', 'nvfp4', 'int4']],
    ['ZImageBase', ['int8_convrot', 'fp8', 'nvfp4', 'int4']],
  ])('offers %s only the formats the apps open', (baseModel, formats) => {
    expect(quantFormatsFor(baseModel)).toEqual(formats);
  });

  // Pony V7 is built on AuraFlow, not SDXL.
  it.each(['Pony V7', 'Flux.1 D', 'Anima', 'No Such Model', null])('offers %s nothing', (name) => {
    expect(quantFormatsFor(name)).toEqual([]);
  });
});
