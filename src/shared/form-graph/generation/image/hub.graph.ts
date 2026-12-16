import { branch, defineGraph, rootScope } from 'form-graph';
import {
  getEcosystemStates,
  supportsEnhancedCompatibility,
  supportsSdcpp,
} from '../ecosystem-gates';
import { boolDef, quantityDef } from '../defs';
import { modelSelectorRules } from '../reconcile';
import { ecosystemFieldSchemas, familyScope, type RootCtx } from '../shared';

import { chroma } from './chroma.graph';
import { flux } from './flux.graph';
import { fluxKontext } from './flux-kontext.graph';
import { flux2 } from './flux2.graph';
import { flux3 } from './flux3.graph';
import { flux2Klein } from './flux2-klein.graph';
import { FLUX3_KLEIN_MAX_QUANTITY, flux3Klein } from './flux3-klein.graph';
import { mossImage } from './moss-image.graph';
import { boogu } from './boogu.graph';
import { krea2 } from './krea2.graph';
import { krea3 } from './krea3.graph';
import { minimaxH3Image } from './minimax-h3-image.graph';
import { fibo2 } from './fibo2.graph';
import { ponyV7 } from './pony-v7.graph';
import { ming } from './ming.graph';
import { museImage } from './muse-image.graph';
import { mai } from './mai.graph';
import { ernie } from './ernie.graph';
import { ideogram } from './ideogram.graph';
import { seedream } from './seedream.graph';
import { anima } from './anima.graph';
import { mageFlow } from './mage-flow.graph';
import { hiDream } from './hi-dream.graph';
import { hiDreamO1 } from './hi-dream-o1.graph';
import { openai } from './openai.graph';
import { lens } from './lens.graph';
import { qwen } from './qwen.graph';
import { nanoBanana } from './nano-banana.graph';
import { wanImage } from './wan-image.graph';
import { grokImage } from './grok.graph';
import { sd } from './sd.graph';
import { zimage } from './zimage.graph';

const maxQuantityByEcosystem: Partial<Record<string, number>> = {
  Flux3Klein: FLUX3_KLEIN_MAX_QUANTITY,
  Flux3Klein_base: FLUX3_KLEIN_MAX_QUANTITY,
};

/**
 * The IMAGE hub: ecosystem selection scoped to image output, the image-only
 * family dispatch (a keyed branch whose table types each arm) and the two
 * fields declared AFTER the family discriminator because they read family state (`enhancedCompatibility` reads the model; `quantity` reads
 * both). Workflow and the output/input computeds live on the root
 * (`../hub.graph.ts`).
 */

export const imageHub = defineGraph<RootCtx>()
  .field('ecosystem', ({ _ext }) => {
    const { compatibleEcosystems, hiddenEcosystems, ecosystemStates } = getEcosystemStates(
      _ext.workflow,
      _ext
    );
    const disabledSet = new Set(ecosystemStates.map((e) => e.key));
    const usableEcosystems = disabledSet.size
      ? compatibleEcosystems.filter((key) => !disabledSet.has(key))
      : compatibleEcosystems;
    const defaultValue = usableEcosystems.includes('ZImageTurbo')
      ? 'ZImageTurbo'
      : usableEcosystems[0] ?? compatibleEcosystems[0] ?? 'SDXL';

    return {
      ...ecosystemFieldSchemas(_ext.workflow, hiddenEcosystems, ecosystemStates, usableEcosystems),
      default: defaultValue,
      // The ecosystem selection is stored per OUTPUT type.
      scope: 'image',
      meta: {
        compatibleEcosystems,
        hiddenEcosystems,
        ecosystemStates,
        mediaType: 'image' as const,
      },
    };
  })
  .use(
    // one entry per family, however many ecosystems it serves — the keys
    // type each arm's `ecosystem` literal
    branch('ecosystem', [
      [['SD1', 'SDXL', 'Pony', 'Illustrious', 'NoobAI'], sd],
      [['ZImageTurbo', 'ZImageBase'], zimage],
      [['Chroma'], chroma],
      [['Flux1', 'FluxKrea'], flux],
      [['Flux1Kontext'], fluxKontext],
      [['Flux2'], flux2],
      [['Flux3'], flux3],
      [['Flux2Klein_9B', 'Flux2Klein_9B_base', 'Flux2Klein_4B', 'Flux2Klein_4B_base'], flux2Klein],
      [['Flux3Klein', 'Flux3Klein_base'], flux3Klein],
      [['MossImage'], mossImage],
      [['Boogu'], boogu],
      [['Krea2'], krea2],
      [['Krea3'], krea3],
      [['MiniMaxH3Image'], minimaxH3Image],
      [['Fibo2'], fibo2],
      [['PonyV7'], ponyV7],
      [['MuseImage'], museImage],
      [['Ming'], ming],
      [['MAI'], mai],
      [['Ernie'], ernie],
      [['Ideogram'], ideogram],
      [['Seedream'], seedream],
      [['Anima'], anima],
      [['MageFlow'], mageFlow],
      [['HiDream'], hiDream],
      [['HiDream-O1'], hiDreamO1],
      [['OpenAI'], openai],
      [['Lens'], lens],
      [['Qwen', 'Qwen2', 'Qwen21', 'Qwen3'], qwen],
      [['NanoBanana'], nanoBanana],
      [['WanImage27'], wanImage],
      [['Grok'], grokImage],
    ] as const)
  )
  // Both read the family's DERIVED ecosystem where one exists; families without a
  // derivation declare nothing and the selection stands.
  .field('enhancedCompatibility', ({ model, effectiveEcosystem, ecosystem, _ext }) =>
    _ext.workflow === 'txt2img' &&
    supportsEnhancedCompatibility(effectiveEcosystem ?? ecosystem, model?.id)
      ? { ...boolDef(false), scope: familyScope({ ecosystem }) }
      : null
  )
  .field('quantity', ({ model, effectiveEcosystem, ecosystem, enhancedCompatibility, _ext }) => {
    const bogoActive =
      !!_ext.flags?.enhancedCompatibilitySdcpp &&
      _ext.workflow === 'txt2img' &&
      supportsSdcpp(effectiveEcosystem ?? ecosystem, model?.id) &&
      enhancedCompatibility !== true;
    const step = bogoActive ? 2 : 1;
    // quantity is shared across image families, so a stored value below bogo's
    // step floor must be corrected, or it fails min(step) and dead-submits.
    // Scoped to image rather than bare: video keeps its own (see video/hub.graph.ts),
    // and a scoped read falls back to the bare key, so a bare image value
    // would leak into video.
    //
    // 🔴 FALLS THROUGH to the def's own `correct`. Overriding it outright covered the
    // floor and silently dropped the CEILING: `max` is the user's own
    // `limits.maxQuantity`, so a quantity written by a trusted ingestion from a wider
    // entitlement stayed above it and dead-submitted.
    const providerCap = maxQuantityByEcosystem[effectiveEcosystem ?? ecosystem];
    const max = Math.min(_ext.limits.maxQuantity, providerCap ?? Infinity);
    const base = quantityDef({ max, step });
    return {
      ...base,
      scope: rootScope('image'),
      correct: (v: number) =>
        v < step ? { value: step, reason: 'quantity_step_floor' } : base.correct?.(v),
    };
  })
  // interactive model picks reconcile selectors the same way the parse boundary does
  .effect(modelSelectorRules);

export type ImageState = ReturnType<typeof imageHub.resolve>;
