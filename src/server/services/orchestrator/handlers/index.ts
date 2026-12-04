import type {
  AceStepAudioStepTemplateWritable,
  ChatCompletionStepTemplateWritable,
  ComfyStepTemplateWritable,
  ImageGenStepTemplateWritable,
  MiniMaxMusic3StepTemplateWritable,
  Model3dPreviewStepTemplateWritable,
  PolyGenStepTemplateWritable,
  PreprocessImageStepTemplateWritable,
  PreprocessVideoStepTemplateWritable,
  PromptEnhancementStepTemplateWritable,
  SoniloAudioGenStepTemplateWritable,
  VideoGenStepTemplateWritable,
  VideoInterpolationStepTemplateWritable,
  YuE2StepTemplateWritable,
} from '@civitai/orchestration-client';

export type StepInput =
  | ComfyStepTemplateWritable
  | ImageGenStepTemplateWritable
  | VideoGenStepTemplateWritable
  | VideoInterpolationStepTemplateWritable
  | AceStepAudioStepTemplateWritable
  | MiniMaxMusic3StepTemplateWritable
  | YuE2StepTemplateWritable
  | SoniloAudioGenStepTemplateWritable
  | ChatCompletionStepTemplateWritable
  | PromptEnhancementStepTemplateWritable
  | PreprocessImageStepTemplateWritable
  | PreprocessVideoStepTemplateWritable
  | PolyGenStepTemplateWritable
  | Model3dPreviewStepTemplateWritable;

export type { GenerationHandlerCtx } from '../orchestration-new.service';
export { defineHandler } from './handler-factory';
