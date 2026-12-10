import { ecosystemKeyForBaseModel } from './checkpoint';
import { isOfficialKrea2Version } from './image/krea2.graph';
import { ECO, getEcosystemDefaults } from '~/shared/constants/basemodel.constants';
import { SULPHUR2_IDS } from './video/ltx.graph';
import { minimaxVariantOf } from './video/minimax.graph';
import { wanVersionOf } from './video/wan.graph';

/**
 * Ecosystems whose handler sends the checkpoint's own AIR (as the model or a `diffusionModel`), so
 * a pinned `+<fileId>` decides which file loads; elsewhere a fixed build is named and the pin is
 * dropped. An allow-list, so a new ecosystem shows no picker until its handler is checked. Submit
 * refuses a pin the built steps do not carry, but cannot see a build that takes the pin and
 * ignores it, which is why official Krea 2 is excluded by hand.
 */
const PINNABLE_ECOSYSTEMS = new Set([
  'SD1',
  'SDXL',
  'Pony',
  'Illustrious',
  'NoobAI',
  'ZImageTurbo',
  'ZImageBase',
  'Chroma',
  'Flux1',
  'FluxKrea',
  'MossImage',
  'Krea2',
  'MiniMaxH3Image',
  'MiniMaxH3',
  'Fibo2',
  'PonyV7',
  'Ming',
  'Anima',
  'MageFlow',
  'HiDream-O1',
  'Qwen21',
  'HyV1',
  'Ace',
]);

/** Whether a user may pick which of this version's files the generator loads. */
export function canPinGenerationFile(version: { id: number; baseModel: string }) {
  const ecosystem = ecosystemKeyForBaseModel(version.baseModel);
  if (!ecosystem) return false;
  // The orchestrator quotes an official Krea 2 version the same whatever file is pinned
  // (docs/features/paid-model-loading.md, "The user's pick").
  if (ecosystem === 'Krea2' && isOfficialKrea2Version(version.id)) return false;
  // These handlers send the checkpoint's AIR on one branch only and name a fixed build on the others:
  // LTXV 2.3 for Sulphur 2, Wan on 2.1, Qwen 2.1 for any version but its default, MiniMax H3 on comfy.
  if (ecosystem === 'LTXV23') return SULPHUR2_IDS.has(version.id);
  if (wanVersionOf(ecosystem)) return wanVersionOf(ecosystem) === 'v2.1';
  if (ecosystem === 'Qwen21') return version.id !== getEcosystemDefaults(ECO.Qwen21)?.model?.id;
  if (ecosystem === 'MiniMaxH3') return minimaxVariantOf({ id: version.id }) === 'comfy';
  return PINNABLE_ECOSYSTEMS.has(ecosystem);
}
