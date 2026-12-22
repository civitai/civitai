import { branch, defineGraph } from 'form-graph';
import {
  soniloDuration,
  soniloOperationOptions,
  soniloVersionIds,
  SONILO_MAX_PROMPT_LENGTH,
  type SoniloOperation,
} from '~/shared/constants/sonilo.constants';
import { checkpointDef } from '../checkpoint';
import { enumDef, sliderDef } from '../defs';
import { familyScope, type FamilyExt } from '../shared';
import { audioPromptDef, coverImageDef, generateCoverDef } from './audio-fields';

type SoniloExt = FamilyExt & { soniloOperation?: SoniloOperation };

const music = defineGraph<SoniloExt>().field('duration', sliderDef(soniloDuration.music));
const soundEffect = defineGraph<SoniloExt>().field(
  'duration',
  sliderDef(soniloDuration.soundEffect)
);

const operations = branch('soniloOperation', [
  [['music'], music],
  [['soundEffect'], soundEffect],
] as const);

export const sonilo = defineGraph<FamilyExt>({ scope: familyScope })
  .field('model', ({ _ext }) =>
    checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      versions: { options: [{ label: 'V1.1', value: soniloVersionIds['V1.1'] }] },
      defaultModelId: soniloVersionIds['V1.1'],
    })
  )
  .field('prompt', audioPromptDef({ maxLength: SONILO_MAX_PROMPT_LENGTH }))
  .field('soniloOperation', enumDef({ options: soniloOperationOptions, default: 'music' }))
  .field('generateCover', ({ soniloOperation }) =>
    soniloOperation === 'music' ? generateCoverDef : null
  )
  .field('images', (bag) => (bag.soniloOperation === 'music' ? coverImageDef(bag) : null))
  .use(operations);
