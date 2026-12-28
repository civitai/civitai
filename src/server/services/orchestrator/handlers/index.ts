import type {
  AceStepAudioStepTemplateWritable,
  ChatCompletionStepTemplateWritable,
  ImageFaceFixStepTemplateWritable,
  ImageGenStepTemplateWritable,
  ImageUpscalerStepTemplateWritable,
  MiniMaxMusic3StepTemplateWritable,
  Model3dPreviewStepTemplateWritable,
  PolyGenStepTemplateWritable,
  PreprocessImageStepTemplateWritable,
  PreprocessVideoStepTemplateWritable,
  PromptEnhancementStepTemplateWritable,
  SeedAudioGenStepTemplateWritable,
  SoniloAudioGenStepTemplateWritable,
  VideoGenStepTemplateWritable,
  VideoInterpolationStepTemplateWritable,
  YuE2StepTemplateWritable,
} from '@civitai/orchestration-client';

export type StepInput =
  | ImageFaceFixStepTemplateWritable
  | ImageUpscalerStepTemplateWritable
  | ImageGenStepTemplateWritable
  | VideoGenStepTemplateWritable
  | VideoInterpolationStepTemplateWritable
  | AceStepAudioStepTemplateWritable
  | MiniMaxMusic3StepTemplateWritable
  | YuE2StepTemplateWritable
  | SoniloAudioGenStepTemplateWritable
  | SeedAudioGenStepTemplateWritable
  | ChatCompletionStepTemplateWritable
  | PromptEnhancementStepTemplateWritable
  | PreprocessImageStepTemplateWritable
  | PreprocessVideoStepTemplateWritable
  | PolyGenStepTemplateWritable
  | Model3dPreviewStepTemplateWritable;

export type { GenerationHandlerCtx } from '../orchestration-new.service';
export { defineHandler } from './handler-factory';
