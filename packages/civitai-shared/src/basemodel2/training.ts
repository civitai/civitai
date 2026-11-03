import { catalogue, data, getBaseModel } from './catalogue';

/** The AIR segments this base model's trained LoRAs carry, which can differ from its own AIR. */
export function getTrainingAirs(key: string): string[] {
  const b = getBaseModel(key);
  return b ? catalogue.trainingAirs(b.id) : [];
}

/**
 * The trainable base models whose LoRAs carry this AIR segment; several share one (SDXL 1.0,
 * Illustrious and Pony train as `sdxl`). For checking a trained LoRA's AIR, such as an epoch's.
 */
export function getBaseModelsByTrainingAir(air: string): string[] {
  return data.baseModel
    .filter((b) => catalogue.isSupported(b.id, 'training'))
    .filter((b) => catalogue.trainingAirs(b.id).includes(air.toLowerCase()))
    .map((b) => b.key);
}
