import { getBaseModelAir } from './basemodel';

/**
 * The quant formats offered per model family, by the family's AIR segment. ComfyUI and Forge Neo
 * must open the format for that family: they don't recognize every format for every architecture.
 */
const QUANT_FORMATS_BY_AIR = new Map<string, readonly string[]>([
  ['sdxl', ['int8_convrot', 'fp8']],
  ['sd1', ['int8_convrot', 'fp8', 'nvfp4']],
  ['zimageturbo', ['int8_convrot', 'fp8', 'nvfp4', 'int4']],
  ['zimagebase', ['int8_convrot', 'fp8', 'nvfp4', 'int4']],
]);

/** The quant formats a version on this base model can be made in; none for a family not listed. */
export function quantFormatsFor(baseModel: string | null | undefined): readonly string[] {
  const air = baseModel ? getBaseModelAir(baseModel) : undefined;
  return (air && QUANT_FORMATS_BY_AIR.get(air)) || [];
}
