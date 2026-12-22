import { branch, defineGraph } from 'form-graph';
import { yue2Duration, yue2ModeOptions, yue2Steps } from '~/shared/constants/yue2.constants';
import { INT32_SEED, enumDef, sliderDef, textDef } from '../defs';
import { checkpointDef } from '../checkpoint';
import { familyScope, type FamilyExt } from '../shared';
import {
  audioLyricsDef,
  audioPromptDef,
  coverImageDef,
  customMusicPromptMeta,
  generateCoverDef,
  instrumentalDef,
  musicModeDef,
} from './audio-fields';

export const yue2VersionIds = { v2: 3337846 } as const;

type YuE2Ext = FamilyExt & { instrumental?: boolean };

const simple = defineGraph<YuE2Ext>().field('prompt', audioPromptDef());

const custom = defineGraph<YuE2Ext>()
  .field('prompt', audioPromptDef({ meta: customMusicPromptMeta }))
  .field('lyrics', (bag: { _ext: YuE2Ext }) =>
    bag._ext.instrumental ? null : audioLyricsDef({ required: true })(bag)
  )
  .field('steps', sliderDef(yue2Steps))
  .field('yue2Mode', ({ _ext }) =>
    enumDef({
      options: _ext.instrumental
        ? yue2ModeOptions.filter((o) => o.value !== 'off')
        : yue2ModeOptions,
      default: 'full',
    })
  )
  .field('yue2Abc', ({ yue2Mode }) => (yue2Mode !== 'off' ? textDef('yue2Abc') : null));

export const yue2 = defineGraph<FamilyExt>({ scope: familyScope })
  .field('model', ({ _ext }) =>
    checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      versions: { options: [{ label: 'v2', value: yue2VersionIds.v2 }] },
      defaultModelId: yue2VersionIds.v2,
    })
  )
  .field('generateCover', generateCoverDef)
  .field('images', coverImageDef)
  .field('duration', sliderDef(yue2Duration))
  .field('seed', INT32_SEED)
  .field('instrumental', instrumentalDef('Compose without sung lyrics. Uses score planning.'))
  .field('musicMode', musicModeDef)
  .use(
    branch('musicMode', [
      [['simple'], simple],
      [['custom'], custom],
    ] as const)
  );
