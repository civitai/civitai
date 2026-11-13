import { z } from 'zod';
import { branch, defFamily, defineGraph } from 'form-graph';
import {
  getInputTypeForWorkflow,
  getOutputTypeForWorkflow,
  workflowConfigByKey,
} from '~/shared/generation/config/workflows';
import {
  WORKFLOW_UNAVAILABLE,
  gateRefusalText,
  mergeGateStates,
  rulesToStates,
} from '~/shared/generation/gates';
import { legacySelectionRules, selectorCoherence } from './selector-coherence';
import type { GenerationCtx } from '~/shared/generation/context';

import { imageHub } from './image/hub.graph';
import { videoHub } from './video/hub.graph';
import { audioHub } from './audio/hub.graph';
import { model3dHub } from './model3d/hub.graph';
import { imageUpscale } from './workflows/image-upscale.graph';
import { avatar } from './workflows/avatar.graph';
import {
  imagePreprocess,
  imageRemoveBackground,
  metadataExtraction,
  promptEnhancement,
} from './workflows/image-simple.graph';
import { videoInterpolation, videoPreprocess, videoUpscale } from './workflows/video-enhance.graph';

/**
 * The composed root: workflow (key migration + gate refusal) and the output/input
 * computeds, then a dispatch to ONE hub per output type — each hub owns its own
 * ecosystems, defaults and head fields. Deliberately NOT one shared `baseModel`
 * field serving all four outputs.
 */

const priorityOptions = ['low', 'normal', 'high'] as const;
const outputFormatOptions = ['jpeg', 'png'] as const;

/** Maps new-format workflow keys back to old format for migration */
const NEW_TO_OLD: Record<string, string> = {
  'image:create': 'txt2img',
  'image:edit': 'img2img:edit',
  'image:draft': 'txt2img:draft',
  'image:face-fix': 'txt2img:face-fix',
  'image:hires-fix': 'txt2img:hires-fix',
  'image:upscale': 'img2img:upscale',
  'image:remove-background': 'img2img:remove-background',
  'video:create': 'txt2vid',
  'video:animate': 'txt2vid',
  'video:first-last-frame': 'img2vid',
  'video:ref2vid': 'img2vid:ref2vid',
  'video:upscale': 'vid2vid:upscale',
  'video:interpolate': 'vid2vid:interpolate',
  'video:edit': 'vid2vid:edit',
  'video:extend': 'vid2vid:extend',
  'audio:create': 'txt2music',
  'model3d:create': 'txt2model3d',
  'model3d:image-to-3d': 'img2model3d',
};

/** Migrate stored workflow key to current format, falling back to txt2img if unknown */
export function migrateWorkflowKey(key: string | undefined): string | undefined {
  if (!key) return key;
  // Migrate old first-last-frame key to img2vid (now an alias on Vidu)
  if (key === 'img2vid:first-last-frame') return 'img2vid';
  const resolved = NEW_TO_OLD[key] ?? key;
  // If the resolved key doesn't match any known workflow, default to txt2img
  if (!workflowConfigByKey.has(resolved)) return 'txt2img';
  return resolved;
}

/** Keyed on the `output` computed, declared above the dispatch. */
const outputHubs = branch('output', [
  [['image'], imageHub],
  [['video'], videoHub],
  [['audio'], audioHub],
  [['model3d'], model3dHub],
] as const);

/**
 * The standalone (no-ecosystem) workflows, each its own branch off the root
 * discriminator. Everything else routes to the per-output ecosystem hubs.
 */
const STANDALONE_WORKFLOWS = new Set([
  'vid2vid:interpolate',
  'vid2vid:upscale',
  'img2img:upscale',
  'img2img:remove-background',
  'img2img:preprocess',
  'img2img:avatar',
  'vid2vid:preprocess',
  'img2meta',
  'prompt:enhance',
]);

const workflowKinds = branch('workflowKind', [
  [['vid2vid:interpolate'], videoInterpolation],
  [['vid2vid:upscale'], videoUpscale],
  [['img2img:upscale'], imageUpscale],
  [['img2img:remove-background'], imageRemoveBackground],
  [['img2img:preprocess'], imagePreprocess],
  [['img2img:avatar'], avatar],
  [['vid2vid:preprocess'], videoPreprocess],
  [['img2meta'], metadataExtraction],
  [['prompt:enhance'], promptEnhancement],
  [['ecosystem'], outputHubs],
] as const);

const WORKFLOW_INPUT = z.string().optional().transform(migrateWorkflowKey);
export const workflowOutput = defFamily(
  (hidden: readonly string[], states: readonly { key: string; message?: string }[]) => {
    const refusals = new Map<string, string>(
      states.map(({ key, message }) => [key, gateRefusalText(WORKFLOW_UNAVAILABLE, message)])
    );
    // Hidden last, so it overwrites: a hidden key never carries a message.
    for (const key of hidden) refusals.set(key, WORKFLOW_UNAVAILABLE);
    return refusals.size
      ? z.string().superRefine((v, ctx) => {
          const refusal = refusals.get(v);
          if (refusal) ctx.addIssue({ code: 'custom', message: refusal });
        })
      : z.string();
  }
);
const priorityInput = defFamily((isMember: boolean) =>
  z
    .enum(priorityOptions)
    .optional()
    .transform((val) => (!isMember && val === 'high' ? ('low' as const) : val))
);
const PRIORITY_OUTPUT = z.enum(priorityOptions);
const OUTPUT_FORMAT_INPUT = z.enum(outputFormatOptions).optional();
const OUTPUT_FORMAT_OUTPUT = z.enum(outputFormatOptions);

/**
 * Parse callers run the raw payload through `reconcileSelectors` first, which also reads an
 * ecosystem key sent in place of `baseModel` (older params, presets, API callers).
 */
export const generationHub = defineGraph<GenerationCtx>()
  .effect(legacySelectionRules)
  .field('workflow', ({ _ext }) => {
    const { hidden, states } = mergeGateStates(
      undefined,
      rulesToStates(_ext.gateRules ?? []).workflows
    );
    return {
      input: WORKFLOW_INPUT,
      output: workflowOutput(hidden, states),
      default: 'txt2img',
      // hiddenWorkflows leave the picker; workflowStates are badged
      meta: { hiddenWorkflows: hidden, workflowStates: states },
    };
  })
  .computed('output', ({ workflow }) => getOutputTypeForWorkflow(workflow))
  .computed('input', ({ workflow }) => getInputTypeForWorkflow(workflow))
  // priority/outputFormat are declared at the ROOT gated on image output, so they
  // apply to the standalone image workflows too, not just the image hub
  .field('priority', ({ output, _ext }) => {
    if (output !== 'image') return null;
    const isMember = _ext.user?.isMember ?? false;
    const options: {
      label: string;
      value: (typeof priorityOptions)[number];
      offset: number;
      lineThrough?: boolean;
      memberOnly?: boolean;
    }[] = isMember
      ? [
          { label: 'High', value: 'low', offset: 10, lineThrough: true },
          { label: 'Highest', value: 'high', offset: 20 },
        ]
      : [
          { label: 'Standard', value: 'low', offset: 0 },
          { label: 'High', value: 'normal', offset: 10 },
          { label: 'Highest', value: 'high', offset: 20, memberOnly: true },
        ];
    return {
      input: priorityInput(isMember),
      output: PRIORITY_OUTPUT,
      default: 'low' as const,
      meta: { options, isMember },
    };
  })
  .field('outputFormat', ({ output, workflow, _ext }) =>
    output !== 'image' || workflow === 'img2img:remove-background'
      ? null
      : {
          input: OUTPUT_FORMAT_INPUT,
          output: OUTPUT_FORMAT_OUTPUT,
          default: 'jpeg' as const,
          meta: {
            options: [
              { label: 'JPEG', value: 'jpeg' as const, offset: 0 },
              { label: 'PNG', value: 'png' as const, offset: 2 },
            ],
            isMember: _ext.user?.isMember ?? false,
          },
        }
  )
  // state-only — `emit: false`, so this key is absent from `parse().data`: standalone
  // workflows get their own arm; everything else rides the per-output ecosystem hubs
  .computed(
    'workflowKind',
    ({ workflow }) => (STANDALONE_WORKFLOWS.has(workflow) ? workflow : 'ecosystem'),
    { emit: false }
  )
  .use(workflowKinds)
  .effect(selectorCoherence);

export type GenerationState = ReturnType<typeof generationHub.resolve>;
