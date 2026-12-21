import { animaVersionIds } from './image/anima.graph';
import { booguVersionIds } from './image/boogu.graph';
import { ernieVersionIds } from './image/ernie.graph';
import { FIBO2_TURBO_BASE_MODEL, fibo2VersionIds } from './image/fibo2.graph';
import { lensVersionIds } from './image/lens.graph';
import { mageFlowVersionIds } from './image/mage-flow.graph';

/**
 * The few-step builds of a full base model, by the versions the graphs give their own sliders.
 * Each is its own base model, opening on its first version.
 */
export const FEW_STEP_BUILDS: readonly {
  name: string;
  source: string;
  versionIds: readonly number[];
}[] = [
  { name: 'Anima Turbo', source: 'Anima', versionIds: [animaVersionIds.turbo] },
  { name: 'Ernie Turbo', source: 'Ernie', versionIds: [ernieVersionIds.turbo] },
  {
    name: 'Boogu Turbo',
    source: 'Boogu',
    versionIds: [booguVersionIds.turbo, booguVersionIds.editTurbo],
  },
  { name: 'Lens Turbo', source: 'Lens', versionIds: [lensVersionIds.turbo] },
  {
    name: 'MageFlow Turbo',
    source: 'MageFlow',
    versionIds: [mageFlowVersionIds.txt2img_turbo, mageFlowVersionIds.edit_turbo],
  },
  { name: FIBO2_TURBO_BASE_MODEL, source: 'Fibo 2.0', versionIds: [fibo2VersionIds.turbo] },
];
